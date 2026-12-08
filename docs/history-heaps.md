# 历史存储与保留规则

当前历史存储使用四张普通 PostgreSQL 表：`records`、`ping_snapshots`、`host_rollup`、`ping_rollup`，不创建分区。Host 按 30 分钟汇总，Ping 按 6 分钟汇总。

## 保留期

以下是新安装的默认值，已有部署以后台保存的设置为准。默认值与校验定义见 [settings/schema.ts](../worker/src/settings/schema.ts)，数据库初始值见 [1_schema.sql](../supabase/migrations/1_schema.sql) 的 settings seed，数据库读取兜底见 [2_functions.sql](../supabase/migrations/2_functions.sql) 的 `cfm_internal.retention_hours`。

| 设置                        | 用途             | 默认值（小时） | 允许范围（小时） |
| --------------------------- | ---------------- | -------------- | ---------------- |
| `record_preserve_time`      | Host 原始数据    | 720            | 48–720           |
| `ping_record_preserve_time` | Ping 原始数据    | 168            | 48–720           |
| `rollup_preserve_time`      | Host / Ping 汇总 | 2160           | 168–8760         |

汇总保留期必须严格大于两类原始保留期的最大值加 2 小时，见 `validateHistoryRetentionInvariant`。增大保留期不会恢复已经删除的数据。

Host 存档间隔与实时刷新间隔独立；Ping 按探测时间保存通过校验的结果，不再逐任务抽稀。采样与报文规则见 [Agent 协议](agent-protocol.md)。

## 汇总构建

`cfm_build_rollup` 为 Host 和 Ping 分别维护 `cfm_internal.rollup_state.watermark`，表示已经处理过的桶结束位置。只构建已闭合桶，从游标继续前进；构建失败时保持原位置，下一轮重试。

当前实现没有 dirty bucket 队列，不回看重算已经越过游标的桶。晚到原始样本不会触发旧汇总更新：即使原始记录仍可读取，已生成的汇总也可能不包含该样本。构建游标与已经移除的全局行数/容量水位线是不同概念。

代码依据：[2_functions.sql](../supabase/migrations/2_functions.sql) 的 `cfm_build_rollup`、`cfm_internal.rollup_range`；同文件开头移除旧 `cfm_internal.rollup_dirty`。

## 历史读取

查询按时间范围和点数预算选择精度，不用固定的七天/小时级切换规则。Ping 较粗查询使用完整汇总桶，未被汇总覆盖的时段和查询边缘从原始数据补齐，避免重复计数；原始记录已过期时只能使用仍保留的汇总。不会为了凑满点数填充缺失数据。

Ping 合并到更大的桶时，计数、求和与极值可合并，百分位按成功样本数加权近似。Host 有独立的半小时汇总层。Host 的纯原始聚合优化要求配置的原始保留窗口与该节点实际最早原始记录都覆盖查询起点；刚延长保留期时仍可能需要混合读取。

代码依据：[history.ts](../worker/src/services/read/history.ts)、[2_functions.sql](../supabase/migrations/2_functions.sql) 的 `cfm_ping_rollup_range`、`cfm_ping_stats_from_rollup`、`cfm_records_range_aggregated`。

## 过期清理

`cfm_history_prune` 按各表保留期删除过期行，不再等待汇总游标或额外的两小时缓冲。因此长期停止汇总维护后，恢复维护也无法从已经过期的原始记录重建历史。

每次调用默认对每个节点、每张表最多删除 5,000 行，使用现有主键查找；后续调度继续清理。事务 advisory lock 防止重复进入。没有全局行数水位线或历史写入熔断，清理后 PostgreSQL 已分配的磁盘空间也不一定立即缩小；保留默认 autovacuum，不在请求或 Cron 事务中运行 `VACUUM FULL`。

清理结果返回 `deleted_rows` 总数与 `deleted` 分表计数；没有删除时不更新 `history_last_prune`。该内部设置不会出现在普通设置响应中，只供服务端维护与管理员深度健康诊断使用。

代码依据：[2_functions.sql](../supabase/migrations/2_functions.sql) 的 `cfm_history_prune`、`cfm_history_maintenance_status`。Worker 的定时清理不受每日审计日志清理开关限制。

## 安装与旧版本

当前迁移仅维护新安装的两份 SQL。不要将已废弃的分区设计说明当作升级指南；从旧版或上游迁入的支持路径是重建数据库，见[部署与更新](deployment.md)。
