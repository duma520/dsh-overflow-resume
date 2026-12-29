/**
 * lib/paths.js —— 数据目录、状态文件与日志的读写。
 *
 * 所有运行期文件都放在 <DSH_HOME>/dsh-overflow-resume/ 下（DSH_HOME 缺省为 ~/.dsh），
 * 也可用环境变量 DSH_OVERFLOW_RESUME_DIR 整体覆盖，便于离线回归测试与多配置隔离。
 * 绝不写入插件代码目录、绝不触碰 app.asar 或会话原始文件。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const APP_DIR_NAME = 'dsh-overflow-resume'

/** DSH 的主目录（配置与会话数据所在处）。 */
export function dshHomeDir() {
  const env = String(process.env.DSH_HOME ?? '').trim()
  if (env !== '') return path.resolve(env)
  return path.join(os.homedir(), '.dsh')
}

/** 本插件的数据目录。 */
export function dataDir() {
  const env = String(process.env.DSH_OVERFLOW_RESUME_DIR ?? '').trim()
  if (env !== '') return path.resolve(env)
  return path.join(dshHomeDir(), APP_DIR_NAME)
}

/** 确保数据目录存在。 */
export function ensureDataDir(dir = dataDir()) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 续跑账本（state.json）。 */
export function statePath(dir = dataDir()) {
  return path.join(dir, 'state.json')
}

/** 运行日志（log.txt）。 */
export function logPath(dir = dataDir()) {
  return path.join(dir, 'log.txt')
}

/** 读 JSON 文件；不存在、为空或损坏时返回 fallback，不抛出。 */
export function readJsonFile(file, fallback = null) {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    if (raw.trim() === '') return fallback
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    /* 极少数环境不支持 Atomics.wait；退化为无等待重试 */
  }
}

/**
 * 原子写 JSON：先写同目录临时文件，再 rename 替换；Windows 上目标被短暂占用时重试，
 * 仍失败则退回 copyFile（同样先写临时文件，避免半截 JSON）。
 */
export function writeJsonAtomic(file, value) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`)
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  let lastError = null
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(tmp, file)
      return true
    } catch (error) {
      lastError = error
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) break
      sleepSync(15 * (attempt + 1))
    }
  }
  try {
    fs.copyFileSync(tmp, file)
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* 临时文件清不掉不影响主文件 */
    }
    return true
  } catch (error) {
    lastError = error
  }
  try {
    fs.unlinkSync(tmp)
  } catch {
    /* ignore */
  }
  throw lastError
}

/** 追加一行运行日志；日志超过 2MB 时滚动为 log.1.txt。任何失败都静默，不影响主流程。 */
export function appendLog(text, dir = dataDir()) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    const file = logPath(dir)
    try {
      const stat = fs.statSync(file)
      if (stat.size > 2 * 1024 * 1024) {
        const old = path.join(dir, 'log.1.txt')
        try {
          fs.unlinkSync(old)
        } catch {
          /* 旧归档不存在 */
        }
        fs.renameSync(file, old)
      }
    } catch {
      /* 日志文件还不存在 */
    }
    fs.appendFileSync(file, `${new Date().toISOString()} ${String(text)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}
