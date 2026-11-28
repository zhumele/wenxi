// parse_proxy.go —— M2：把 /api/parse/* 反向代理到本机 parser-service。
//
// 设计依据（wenxi-fnos-plan/08-M2-解析接入方案.md §2）：
//
//   - 落点在 http.Server.Handler 外层（pkg/rest 完全看不到这些请求），
//     否则 ASTERLINK_API_TOKEN 一开，token 中间件会把浏览器的 /api/parse
//     请求全拦成 401，且违反「只加不改上游」。
//   - 路径映射是纯 StripPrefix("/api/parse")：/api/parse/parse → /parse、
//     /api/parse/accounts/export → /accounts/export，Go 侧不维护映射表，
//     parser 加路由不用改这里（契约 §0 的端点全部由此覆盖）。
//   - 三个必须显式处理的坑（缺一个生产上就会出问题）：
//     1. req.Host 必须重写成 127.0.0.1:8788——NewSingleHostReverseProxy
//     不重写 Host，转发出去还是客户端写的 127.0.0.1:8787；
//     2. Transport.ResponseHeaderTimeout 必设——/parse 同步打上游网盘，
//     实测 1–45s，无超时会把浏览器连接一起拖死；
//     3. ErrorHandler 必须输出结构化 JSON——parser 不可达时 Go 默认返回
//     纯文本 "502 Bad Gateway"，前端就得写两套错误解析。
//
// 对外错误形状与契约 §0 一致：{"ok":false,"error":"<code>"}。
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"time"
)

// parserUpstream 是 parser-service 的监听地址（契约 §0：127.0.0.1:8788）。
// 仅测试可用 ASTERLINK_PARSER_URL / ASTERLINK_PARSER_ADDR 覆盖（见 parserAddr）；
// 生产路径不设这些变量，行为与契约完全一致。
const parserUpstream = "http://127.0.0.1:8788"

// parsePathPrefix 是对外统一前缀；strip 之后就是 parser 的真实路由。
const parsePathPrefix = "/api/parse"

// 上游超时口径来自 T8 实测（/parse 单次 1–45s）：
// 拨号 5s 必须快失败（parser 没起就是没起），响应头 60s 覆盖最慢的一次解析。
const (
	parserDialTimeout           = 5 * time.Second
	parserResponseHeaderTimeout = 60 * time.Second
)

// parserAddr 返回 parser 上游地址。逃生阀认两个名字：
//   - ASTERLINK_PARSER_URL（08 文档 §4.2 L228 的口径，优先）；
//   - ASTERLINK_PARSER_ADDR（早期测试口径，别名保留）。
//
// 都不设则用契约默认 parserUpstream，生产行为与契约完全一致。
func parserAddr() string {
	for _, key := range []string{"ASTERLINK_PARSER_URL", "ASTERLINK_PARSER_ADDR"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			if !strings.Contains(v, "://") {
				v = "http://" + v
			}
			return v
		}
	}
	return parserUpstream
}

// parseMux 精确前缀匹配 /api/parse 与 /api/parse/，其余路径原样交回内核。
// 内核的 CORS / token / recover 中间件行为完全不变。
func parseMux(fallback http.Handler, parse http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == parsePathPrefix || strings.HasPrefix(r.URL.Path, parsePathPrefix+"/") {
			parse.ServeHTTP(w, r)
			return
		}
		fallback.ServeHTTP(w, r)
	})
}

// newParseProxy 构造指向 target 的反代（外层已由 parseMux 保证前缀匹配）。
func newParseProxy(target *url.URL) http.Handler {
	proxy := httputil.NewSingleHostReverseProxy(target)
	baseDirector := proxy.Director
	proxy.Director = func(req *http.Request) {
		// 先剥前缀再交给官方 Director：/api/parse/parse → /parse。
		req.URL.Path = strings.TrimPrefix(req.URL.Path, parsePathPrefix)
		if req.URL.Path == "" {
			req.URL.Path = "/"
		}
		if req.URL.RawPath != "" {
			req.URL.RawPath = strings.TrimPrefix(req.URL.RawPath, parsePathPrefix)
		}
		baseDirector(req)
		// 坑 1：官方 Director 不重写 Host，必须显式改掉。
		req.Host = target.Host
	}
	// 坑 2：默认 Transport 没有 ResponseHeaderTimeout。
	proxy.Transport = &http.Transport{
		DialContext:           (&net.Dialer{Timeout: parserDialTimeout}).DialContext,
		ResponseHeaderTimeout: parserResponseHeaderTimeout,
		ForceAttemptHTTP2:     true,
	}
	// 坑 3：上游错误一律结构化 JSON，不用 Go 默认的纯文本/HTML 错误页。
	proxy.ErrorHandler = parserErrorHandler
	// 反代自己打日志走 stderr，不碰内核 logger（内核在 ProductionMode 下
	// 写 stateDir/logs，反代不混进去，排查 parser 问题时两边分开看）。
	proxy.ErrorLog = nil
	return http.StripPrefix(parsePathPrefix, proxy)
}

// parserErrorHandler 把反代层的失败转成 {"ok":false,"error":"<code>"}：
//
//	parser_unavailable 503 —— dial 失败（parser 没起/端口没监听）
//	parser_timeout     504 —— 上游响应头超时（网盘卡死，见超时口径）
//	parser_error       502 —— 其余传输层错误
//
// 注意：parser 正常返回的 4xx/5xx 会原样透传（含其响应体），不经这里——
// 反代只负责"够不到 parser"的失败，不篡改 parser 自己的错误。
func parserErrorHandler(w http.ResponseWriter, r *http.Request, err error) {
	code := "parser_error"
	status := http.StatusBadGateway
	var netErr *net.OpError
	switch {
	case errors.As(err, &netErr) && netErr.Op == "dial":
		// 连不上 127.0.0.1:8788（ECONNREFUSED 等）：parser 不可达。
		code, status = "parser_unavailable", http.StatusServiceUnavailable
	case isTimeoutErr(err):
		code, status = "parser_timeout", http.StatusGatewayTimeout
	}
	fmt.Fprintf(os.Stderr, "parse 反代失败: %s %s: %v\n", r.Method, r.URL.Path, err)
	writeParseError(w, status, code)
}

// isTimeoutErr 判定超时（覆盖 net.Error 的 Timeout() 与 context.DeadlineExceeded）。
func isTimeoutErr(err error) bool {
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return true
	}
	return errors.Is(err, context.DeadlineExceeded)
}

// writeParseError 输出契约形状的错误 JSON：{"ok":false,"error":"<code>"}。
func writeParseError(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":    false,
		"error": code,
	})
}
