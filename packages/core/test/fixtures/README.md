# 本地测试 TLS 材料

`localhost-cert.pem` / `localhost-key.pem` 仅用于测试：自签证书的 SAN 为 `localhost` 和 `127.0.0.1`，有效期至 2036 年。它只供 `network.test.ts`、VS Code 冒烟和 `pnpm network:lab` 启动本地假 HTTPS 端点使用，不是任何真实服务的凭据，也不要复用到其他环境。
