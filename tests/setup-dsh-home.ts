/**
 * 测试全局隔离：额度快照等落盘一律写到一次性临时目录，绝不碰用户真实的 ~/.dsh。
 *
 * DSH 宿主给会话 shell 注入 DSH_HOME=/Users/<user>/.dsh，普通终端 unset 时也会回退到
 * homedir()/.dsh——两种都指向真实目录。共享包 dsh-model-quota 的路径解析「调用时才读
 * process.env」，不设这个变量就会把测试夹具写进真实 ~/.dsh/model-quota/。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-codex-test-home-'))
