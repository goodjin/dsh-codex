/**
 * Codex 模型行在宿主模型目录里的 provider id。
 *
 * 客户端（浏览器侧）没有现成的常量可引（宿主侧的 `QUOTA_PROVIDER` 不进客户端构建），
 * 在这里声明一份，用 `tests/codex-provider-id.spec.ts` 与宿主侧常量对齐。
 * 值必须与 cordis.patch.yml 的挂载行 `acp-codex-global`（宿主加 `acp:` 前缀）逐字一致。
 */
export const CODEX_PROVIDER_ID = 'acp:acp-codex-global'
