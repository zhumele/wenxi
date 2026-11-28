// wenxi-server 是文析助手（AsterLink）的飞牛 fnOS 服务入口。
//
// 它把 Gopeed 下载内核（pkg/rest）作为唯一的 HTTP 服务拉起来，并负责三件
// 内核自己不管的事：把进程工作目录切到可写的数据目录、把下载目录写进下载器
// 的持久化配置、以及监听 SIGTERM/SIGINT 做优雅退出。
//
// 设计约束（均来自本机实测，不是推测）：
//  1. rest.BuildServer 构造时传 DownloadConfig.DownloadDir 不生效——Bolt 里
//     只要已有 config 记录（或 Setup 里 FirstLoad 后 DownloadDir 为空），
//     下载就会落到进程 CWD。必须 GetConfig() → 改 DownloadDir → Init() →
//     PutConfig() 才会真正生效。
//  2. 进程 CWD 必须切到有写权限的数据目录，否则 BT 的 DataDir 等内核侧相对
//     路径会落进 fpk 的安装目录，卸载即丢数据。
//  3. 静态前端用 embed 打进二进制，避免 fpk 里再做路径拼接。
package main

import (
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/GopeedLab/gopeed/pkg/rest"
	"github.com/GopeedLab/gopeed/pkg/rest/model"
)

// 默认值集中在这里，方便与 fpk 的 cmd/main 保持一份口径。
const (
	// defaultPort 与 fnos/manifest 的 service_port 一致。
	defaultPort = "8787"
	// stateSubDir 存放 Bolt 库与内核日志，卸载时随 $TRIM_PKGVAR 一起清掉。
	stateSubDir = "state"
	// downloadsSubDir 是既没有 data-share 也没有显式指定时的兜底下载目录。
	downloadsSubDir = "downloads"
	// shutdownTimeout 是给 HTTP 在途请求与任务落盘留的时间。
	shutdownTimeout = 10 * time.Second
)

// webFS 内嵌前端产物。T4 会覆盖 web/ 下的内容；本轮先放占位 index.html，
// 保证 embed 指令可编译、服务根路径不是 404。
//
//go:embed web
var webFS embed.FS

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "wenxi-server 启动失败: %v\n", err)
		os.Exit(1)
	}
}

func run() error {
	// ---- 1. 解析运行参数（环境变量优先级见各 resolve* 函数）----
	port, err := resolvePort()
	if err != nil {
		return err
	}
	dataDir, err := resolveDataDir()
	if err != nil {
		return err
	}
	downloadDir, downloadSource, downloadForced, err := resolveDownloadDir(dataDir)
	if err != nil {
		return err
	}

	// 数据目录必须尽早建好：Bolt 库与内核日志都写在这里。
	stateDir := filepath.Join(dataDir, stateSubDir)
	if err := ensureDir(stateDir); err != nil {
		return fmt.Errorf("数据目录不可用（来自 %s）: %w", dataSource(), err)
	}
	// 下载目录建不出来就直接失败，不退回到 CWD——退回去的结果是文件落在
	// 安装目录里，用户既看不到、卸载还会被删掉。
	if err := ensureDir(downloadDir); err != nil {
		return fmt.Errorf("下载目录不可用（来自 %s，值为 %s）: %w", downloadSource, downloadDir, err)
	}

	// ---- 2. 切 CWD：必须在 BuildServer 之前 ----
	// 内核里 BT 的 DataDir、torrent 临时文件等都是按相对路径落在 CWD 的，
	// 而 fpk 的进程 CWD 往往是安装目录（卸载即丢）。这里统一挪到 dataDir。
	if err := os.Chdir(dataDir); err != nil {
		return fmt.Errorf("切换工作目录到 %s: %w", dataDir, err)
	}

	// ---- 3. 静态前端 ----
	webRoot, err := fs.Sub(webFS, "web")
	if err != nil {
		return fmt.Errorf("加载内嵌界面资源: %w", err)
	}

	// ---- 4. 组装内核配置 ----
	apiToken := os.Getenv("ASTERLINK_API_TOKEN")
	cfg := &model.StartConfig{
		Network: "tcp",
		Address: "0.0.0.0:" + port,
		// bolt：任务列表与配置要跨重启保留（内存存储重启即清空）。
		Storage:    model.StorageBolt,
		StorageDir: stateDir,
		// ProductionMode=true 时内核日志写 stateDir/logs 而不是 stdout；
		// ASTERLINK_LOG_STDOUT=1 可临时改回 stdout 便于排查。
		ProductionMode: os.Getenv("ASTERLINK_LOG_STDOUT") != "1",
		WebEnable:      true,
		WebFS:          webRoot,
		// ApiToken 为空字符串 = 不启用鉴权（Gopeed 的行为：enableApiToken
		// 只在非空时为 true）。
		//
		// ⚠ 启用后校验的是**全部路径**，不只是 /api/*：pkg/rest/server.go 里的
		// 中间件对任何没带 X-Api-Token 的请求直接 401，连 / 与 /index.html
		// 也一样。浏览器导航和 fnOS 桌面 iframe 无法附加自定义请求头，所以
		// 一旦开启，网页界面就打不开了（实测：裸 GET / → 401）。
		// 因此默认必须为空；要开就在前端另做一层，或只在纯 API 场景使用。
		ApiToken: apiToken,
	}

	srv, listener, err := rest.BuildServer(cfg)
	if err != nil {
		return fmt.Errorf("启动下载内核: %w", err)
	}

	// ---- 4b. M2：/api/parse/* 反代包在内核 Handler 外层 ----
	// 只加这一层：/api/parse 前缀先被截走转发 parser-service（127.0.0.1:8788），
	// pkg/rest 根本收不到这些请求，token 中间件也就拦不到（08 文档 §2.2）。
	// 其余路径原样交还给内核的 mux（CORS / token / recover 中间件行为不变）。
	// 注意是包装同一个 *http.Server 实例的 Handler 字段，不替换实例——
	// rest.Stop() 里的 Shutdown 操作的仍是这个对象，优雅退出不受影响。
	upstream := srv.Handler
	srv.Handler = parseMux(upstream, newParseProxy(mustParseURL(parserAddr())))

	// ---- 5. 下载目录写进内核配置（硬要求 #1）----
	// 必须在这一步做，且必须在 BuildServer 之后：Setup() 才刚把持久化配置读出来。
	effectiveDownloadDir, err := applyDownloadDir(downloadDir, downloadForced, downloadSource)
	if err != nil {
		return err
	}

	// ---- 6. 起服务 + 等信号 ----
	serveErr := make(chan error, 1)
	go func() {
		if err := srv.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErr <- err
		}
	}()

	printBanner(listener, dataDir, effectiveDownloadDir, apiToken)

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sig)

	select {
	case s := <-sig:
		fmt.Printf("收到信号 %s，开始优雅退出\n", s)
	case err := <-serveErr:
		shutdown()
		return fmt.Errorf("HTTP 服务异常退出: %w", err)
	}

	shutdown()
	fmt.Println("wenxi-server 已停止")
	return nil
}

// shutdown 关闭 HTTP 服务与下载内核。
// rest.Stop() 内部会先 Shutdown HTTP（3s），再 Downloader.Close()（暂停所有
// 任务、关 fetcher、刷盘）。这里额外包一层超时，避免卡死导致 fpk 停不下来。
func shutdown() {
	done := make(chan struct{})
	go func() {
		defer close(done)
		rest.Stop()
	}()
	select {
	case <-done:
	case <-time.After(shutdownTimeout):
		fmt.Fprintln(os.Stderr, "优雅退出超时，强制结束")
	}
	// 留一点余量给内核把 task 状态写进 Bolt。
	time.Sleep(100 * time.Millisecond)
}

// applyDownloadDir 把目标下载目录写进内核的持久化配置，并返回实际生效的目录。
//
// 生效规则：
//   - forced（显式 ASTERLINK_DOWNLOAD_DIR）：每次都覆盖，管理员意图优先；
//   - 未 forced 且存储里的 DownloadDir 为空：写入默认值（首次启动）；
//   - 未 forced 且存储里已有值：保留它——这是用户在 Web 端设过的目录，
//     不能被环境变量的默认值悄悄改掉。
//
// 注意：函数返回值才是真实生效的目录，banner 必须打印它而不是入参，
// 否则"沿用已保存配置"的分支会打印一个并未生效的路径。
func applyDownloadDir(wanted string, forced bool, source string) (string, error) {
	c, err := rest.Downloader.GetConfig()
	if err != nil {
		return "", fmt.Errorf("读取内核配置: %w", err)
	}
	current := c.DownloadDir

	if !forced && current != "" {
		if err := ensureDir(current); err != nil {
			// 已保存的目录失效（例如 data-share 被移除）时不能静默失败：
			// 那样每个新任务都会在下载开始后才报错。明确要求显式覆盖。
			return "", fmt.Errorf(
				"内核里已保存的下载目录 %s 不可用: %w；"+
					"如要改用环境变量指定的目录 %s，请设置 ASTERLINK_DOWNLOAD_DIR",
				current, err, wanted)
		}
		fmt.Printf("下载目录沿用内核已保存的配置: %s（环境变量 %s 未强制覆盖）\n", current, source)
		return current, nil
	}

	if current == wanted {
		return current, nil
	}

	c.DownloadDir = wanted
	// Init() 补齐 MaxRunning / ProtocolConfig / Proxy 等零值字段，避免
	// PutConfig 把不完整的结构写进库。
	c.Init()
	if err := rest.Downloader.PutConfig(c); err != nil {
		return "", fmt.Errorf("写入下载目录配置: %w", err)
	}

	// 回读校验：这一步失败说明 PutConfig 没落进 Bolt，下载仍会跑偏。
	got, err := rest.Downloader.GetConfig()
	if err != nil {
		return "", fmt.Errorf("回读内核配置: %w", err)
	}
	if got.DownloadDir != wanted {
		return "", fmt.Errorf("下载目录写入未生效: 期望 %s，实际 %s", wanted, got.DownloadDir)
	}
	fmt.Printf("下载目录已写入内核配置: %q → %s（来自 %s）\n", current, wanted, source)
	return wanted, nil
}

// resolvePort 端口优先级：ASTERLINK_PORT > TRIM_SERVICE_PORT > 8787。
func resolvePort() (string, error) {
	raw := firstNonEmpty(os.Getenv("ASTERLINK_PORT"), os.Getenv("TRIM_SERVICE_PORT"), defaultPort)
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	// 0 允许：交给内核分配随机端口，便于并行自测（banner 会打印真实端口）。
	if err != nil || n < 0 || n > 65535 {
		return "", fmt.Errorf("端口不合法: %q（来自 %s）", raw, portSource())
	}
	return strconv.Itoa(n), nil
}

func portSource() string {
	switch {
	case os.Getenv("ASTERLINK_PORT") != "":
		return "ASTERLINK_PORT"
	case os.Getenv("TRIM_SERVICE_PORT") != "":
		return "TRIM_SERVICE_PORT"
	default:
		return "默认值"
	}
}

// resolveDataDir 数据目录优先级：ASTERLINK_DATA_DIR > TRIM_PKGVAR > "."。
// 返回绝对路径（CWD 会随后被切到这里，保留相对路径会自指）。
func resolveDataDir() (string, error) {
	raw := firstNonEmpty(os.Getenv("ASTERLINK_DATA_DIR"), os.Getenv("TRIM_PKGVAR"), ".")
	return absPath(raw)
}

func dataSource() string {
	switch {
	case strings.TrimSpace(os.Getenv("ASTERLINK_DATA_DIR")) != "":
		return "ASTERLINK_DATA_DIR"
	case strings.TrimSpace(os.Getenv("TRIM_PKGVAR")) != "":
		return "TRIM_PKGVAR"
	default:
		return "默认值 ."
	}
}

// resolveDownloadDir 下载目录优先级：
//
//	ASTERLINK_DOWNLOAD_DIR
//	> TRIM_DATA_SHARE_PATHS（按 ':' 切分，取第一个绝对路径）
//	> <dataDir>/downloads
//
// 返回的 source 用于错误信息（告诉运维是哪个变量指到了不可写的目录）；
// forced=true 表示第一个来源显式指定了目录（用于决定是否覆盖已存配置）。
func resolveDownloadDir(dataDir string) (dir, source string, forced bool, err error) {
	if v := strings.TrimSpace(os.Getenv("ASTERLINK_DOWNLOAD_DIR")); v != "" {
		p, err := absPath(v)
		return p, "ASTERLINK_DOWNLOAD_DIR", true, err
	}
	if v := os.Getenv("TRIM_DATA_SHARE_PATHS"); v != "" {
		for _, item := range strings.Split(v, ":") {
			item = strings.TrimSpace(item)
			if item != "" && filepath.IsAbs(item) {
				p, err := absPath(item)
				return p, "TRIM_DATA_SHARE_PATHS", false, err
			}
		}
		// 有 TRIM_DATA_SHARE_PATHS 但里面没有绝对路径：退回 dataDir/downloads，
		// 并明确告警，避免以为落在了 data-share 里。
		fmt.Fprintf(os.Stderr, "警告: TRIM_DATA_SHARE_PATHS=%q 中没有绝对路径，改用 %s/%s\n",
			v, dataDir, downloadsSubDir)
	}
	return filepath.Join(dataDir, downloadsSubDir), "默认值 <dataDir>/" + downloadsSubDir, false, nil
}

// ensureDir 建目录并做一次真实写探测——MkdirAll 成功不代表可写
// （只读挂载、data-share 权限没给 rw 都会在真写时炸）。
func ensureDir(dir string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	probe, err := os.CreateTemp(dir, ".wenxi-write-probe-*")
	if err != nil {
		return fmt.Errorf("目录不可写: %w", err)
	}
	name := probe.Name()
	probe.Close()
	return os.Remove(name)
}

func absPath(p string) (string, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", fmt.Errorf("解析绝对路径 %q: %w", p, err)
	}
	return abs, nil
}

func printBanner(listener net.Listener, dataDir, downloadDir, apiToken string) {
	auth := "未启用（ASTERLINK_API_TOKEN 为空）"
	if apiToken != "" {
		auth = "已启用（请求需带 X-Api-Token 头）"
	}
	fmt.Printf("wenxi-server 已启动\n")
	fmt.Printf("  监听地址: http://%s\n", listener.Addr().String())
	fmt.Printf("  数据目录: %s\n", dataDir)
	fmt.Printf("  下载目录: %s\n", downloadDir)
	fmt.Printf("  鉴权    : %s\n", auth)
	fmt.Printf("  PID     : %d\n", os.Getpid())
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// mustParseURL 解析常量上游地址；解析失败只能是代码写错了，直接崩掉
// 比带着一个空 upstream 起服务更容易被发现。
func mustParseURL(raw string) *url.URL {
	u, err := url.Parse(raw)
	if err != nil {
		panic(fmt.Sprintf("解析上游地址 %q: %v", raw, err))
	}
	return u
}
