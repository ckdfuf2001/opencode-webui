import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

vi.mock('bun:sqlite', () => ({
  Database: class {
    inner: DatabaseSync
    constructor(file: string) { this.inner = new DatabaseSync(file) }
    exec(sql: string) { return this.inner.exec(sql) }
    query(sql: string) {
      const stmt = this.inner.prepare(sql)
      return {
        get: (...args: unknown[]) => stmt.get(...(args as never[])),
        all: (...args: unknown[]) => stmt.all(...(args as never[])),
        run: (...args: unknown[]) => stmt.run(...(args as never[])),
      }
    }
    close() { this.inner.close() }
  },
}))

vi.mock('@opencode-webui/shared', () => ({ ENV: {}, getWorkspacePath: () => '/ws' }))

import { trimSessionMessagesBefore } from '../../src/services/opencode-db'

let dbPath = ''
let db: DatabaseSync

beforeEach(() => {
  dbPath = path.join(os.tmpdir(), `trim-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
  db = new DatabaseSync(dbPath)
  db.exec(`
    create table session (id text primary key, cost real default 0, tokens_input integer default 0, tokens_output integer default 0, tokens_reasoning integer default 0, tokens_cache_read integer default 0, tokens_cache_write integer default 0, time_updated integer default 0);
    create table message (id text primary key, session_id text, time_created integer, time_updated integer, data text);
    create table part (id text primary key, message_id text, session_id text, time_created integer, time_updated integer, data text);
    create table todo (session_id text, content text, status text, priority text, position integer, time_created integer, time_updated integer, primary key (session_id, position));
    insert into session (id) values ('s1');
    insert into message values ('m1','s1',100,100,'{"time":{"created":100}}');
    insert into message values ('m2','s1',200,200,'{"time":{"created":200}}');
    insert into message values ('m3','s1',300,300,'{"time":{"created":300}}');
    insert into message values ('m4','s1',400,400,'{"time":{"created":400}}');
    insert into part values ('p1','m1','s1',100,100,'{}');
    insert into part values ('p3','m3','s1',300,300,'{}');
  `)
  process.env.OPENCODE_DB_PATH = dbPath
})

afterEach(() => { db.close(); fs.unlinkSync(dbPath); delete process.env.OPENCODE_DB_PATH })

describe('trimSessionMessagesBefore', () => {
  it('기준 메시지 이전의 오래된 메시지/파트만 지우고 최근은 남긴다', async () => {
    const result = await trimSessionMessagesBefore('s1', 'm3')
    expect(result.messagesRemoved).toBe(2)
    expect(result.partsRemoved).toBe(1)
    expect(result.remainingMessages).toBe(2)
    expect(db.prepare('select id from message order by id').all()).toEqual([{ id: 'm3' }, { id: 'm4' }])
    expect(db.prepare('select id from part').all()).toEqual([{ id: 'p3' }])
  })

  it('기준 메시지가 없으면 아무것도 지우지 않는다', async () => {
    const result = await trimSessionMessagesBefore('s1', 'missing')
    expect(result.messagesRemoved).toBe(0)
    expect(result.remainingMessages).toBe(4)
  })
})
