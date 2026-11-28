# app/bin/

`.fpk` 里 `app/` 下的内容会原样落到 `/var/apps/asterlink/target/`，
`cmd/main` 期望的服务二进制路径是：

```
${TRIM_APPDEST}/bin/wenxi-server
```

## 这个目录当前为什么是空的

Go 服务二进制由 **task-3（goserver）** 提供，构建由 **task-6 的 scripts/build.sh** 编入：

```
native/gopeed/  (GOFLAGS=-mod=vendor, CGO_ENABLED=0, GOOS=linux, GOARCH=amd64)
   └─ go build -o fnos/app/bin/wenxi-server ./cmd/wenxi-server
```

本目录只放「已经编好的产物」，不放源码。仓库里不加占位二进制 —— 一个假的
`wenxi-server` 会让 `main start` 的存活检查误判成功，比缺文件更难排查。

## 空目录仍然可以打包

已实测：`app/bin/` 为空时 `fnpack build` 正常通过（app.tgz 里会有空的 `bin/`）。
安装后 `main start` 会明确报错并写 `$TRIM_TEMP_LOGFILE`：

```
下载服务二进制缺失或不可执行: /var/apps/asterlink/target/bin/wenxi-server
```

## 二进制要求

- 静态链接（`CGO_ENABLED=0`），不依赖 NAS 上的 glibc 版本
- 可执行位 `0755`，`fnpack build` 会保留文件权限
- 架构与 manifest 的 `platform = x86` 一致（x86_64）

## M2 预留

Dart 解析服务（`wenxi-parser`）落地后同样放这里，由 `cmd/main` 用第二个 PID 文件
管理启停顺序（先 parser 后 server，停时反序）。当前 `main` 尚未包含这段逻辑。
