第三方托管主题必须固定到 GitHub Release tag 或完整 commit，不接受裸仓库、latest 或分支。旧配置需要重新选择固定版本；更新前会回落内置主题。Release tag 的资产仍可能被仓库维护者替换，可选 SHA-256 校验锁定 theme.tar.gz 的字节。主题页面的 connect-src 仅允许同源连接。

修改密码会轮换数据库 session_version，清除当前 isolate 的会话缓存，并删除当前 Cloudflare 机房中旧版本的 Cache API 键。Cache API 按机房隔离，其他机房的已缓存会话仍可能在最长 30 秒的缓存有效期内被接受；这不是全局即时撤销。敏感操作的 MFA 门禁会重新读取数据库会话版本。

历史分区与父表使用相同业务角色：cf_monitor_app 和 service_role。新分区在创建事务内开启并强制 RLS，回收 PUBLIC、anon 和 authenticated 的全部表权限。重放 1_schema.sql 会回填存量分区的保护，不修改共享 schema 中其他应用的默认权限。
