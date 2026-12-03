# Redis 插件说明

本插件通过 Redis 的公开协议（RESP2，TCP / TLS）连接用户自己部署的 Redis 服务端，协议客户端是本插件自己写的，不包含 Redis 或任何第三方客户端库的代码。

- Redis 本体的许可证随版本不同（7.4 起为 RSALv2 / SSPLv1 双许可，8.0 起增加 AGPLv3；更早版本为 BSD-3-Clause）。本插件不分发 Redis。
- "Redis" 是 Redis Ltd. 的商标，本插件与 Redis 项目及其权利人没有隶属关系，也未获得其背书。
- 凭据（账号、密码）只保存在本机插件数据目录里。
