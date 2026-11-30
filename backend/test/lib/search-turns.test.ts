import { describe, expect, it } from 'vitest'
import { buildTurnTreeText, groupExportTurns, groupSearchHits, groupTurnItems, idsInRangeWithTurns, isResponseHit, sliceTurnRows } from '@opencode-webui/shared/lib/searchTurns'

/**
 * F1-2: 검색 결과 턴 그룹화 (user → 다음 user, 세션별) + "응답에서 일치" 판정.
 * turnSelection.ts의 체크박스 규칙과 같은 턴 경계를 쓴다.
 */
const H = (sessionId: string, messageId: string, role: string, turnIndex: number) => ({
  sessionId,
  messageId,
  role,
  turnIndex,
})

describe('groupSearchHits', () => {
  it('user부터 다음 user 전까지를 한 턴으로 묶는다', () => {
    const hits = [
      H('s1', 'u1', 'user', 0),
      H('s1', 'a1', 'assistant', 1),
      H('s1', 'a2', 'assistant', 2),
      H('s1', 'u2', 'user', 3),
      H('s1', 'a3', 'assistant', 4),
    ]
    const groups = groupSearchHits(hits)
    expect(groups.map((g) => g.hitIndexes)).toEqual([[0, 1, 2], [3, 4]])
    expect(groups[0]!.key).toBe('s1:u1')
    expect(groups[1]!.key).toBe('s1:u2')
  })
  it('세션이 다르면 따로 묶는다', () => {
    const hits = [H('s1', 'u1', 'user', 0), H('s2', 'u9', 'user', 5), H('s1', 'a1', 'assistant', 1)]
    const groups = groupSearchHits(hits)
    expect(groups.map((g) => g.hitIndexes)).toEqual([[0], [1], [2]])
  })
  it('user 없이 시작하면 앞부분은 따로 묶는다', () => {
    const hits = [H('s1', 'a0', 'assistant', 0), H('s1', 'u1', 'user', 1)]
    const groups = groupSearchHits(hits)
    expect(groups.map((g) => g.hitIndexes)).toEqual([[0], [1]])
  })
})

describe('isResponseHit', () => {
  it('user가 아니면 응답에서 일치', () => {
    expect(isResponseHit({ sessionId: 's', messageId: 'a', role: 'assistant' })).toBe(true)
    expect(isResponseHit({ sessionId: 's', messageId: 'u', role: 'user' })).toBe(false)
    expect(isResponseHit({ sessionId: 's', messageId: 'x' })).toBe(false)
  })
})

describe('idsInRangeWithTurns', () => {
  const ids = ['u1', 'a1', 'a2', 'u2', 'a3']
  const roles = ['user', 'assistant', 'assistant', 'user', 'assistant']
  it('끝 지점이 사용자면 그 턴의 답변까지 포함한다', () => {
    expect(idsInRangeWithTurns(ids, roles, 0, 3)).toEqual(['u1', 'a1', 'a2', 'u2', 'a3'])
  })
  it('시작 지점이 AI면 속한 턴의 사용자부터 포함한다', () => {
    expect(idsInRangeWithTurns(ids, roles, 1, 2)).toEqual(['u1', 'a1', 'a2'])
  })
  it('양 끝이 AI면 양쪽 턴을 모두 포함한다', () => {
    expect(idsInRangeWithTurns(ids, roles, 1, 4)).toEqual(['u1', 'a1', 'a2', 'u2', 'a3'])
  })
})

describe('sliceTurnRows', () => {
  const rows = [
    { messageId: 'a0', role: 'assistant', text: '이전 턴', turnIndex: 0 },
    { messageId: 'u1', role: 'user', text: '질문', turnIndex: 1 },
    { messageId: 'a1', role: 'assistant', text: '답변 1', turnIndex: 2 },
    { messageId: 'a2', role: 'assistant', text: '마지막 답변', turnIndex: 3 },
    { messageId: 'u2', role: 'user', text: '다음 질문', turnIndex: 4 },
  ]
  it('사용자 메시지부터 다음 사용자 전까지 자른다', () => {
    expect(sliceTurnRows(rows, 'u1').map((r) => r.messageId)).toEqual(['u1', 'a1', 'a2'])
  })
  it('입력 순서가 뒤섞여도 turnIndex로 정렬한다', () => {
    expect(sliceTurnRows([rows[2]!, rows[0]!, rows[4]!, rows[1]!, rows[3]!], 'u1').map((r) => r.messageId)).toEqual(['u1', 'a1', 'a2'])
  })
})

describe('groupTurnItems', () => {
  it('전체 목록도 사용자 턴 단위로 묶는다', () => {
    const items = [
      { id: 'u1', role: 'user', preview: '질문' },
      { id: 'a1', role: 'assistant', preview: '답변 1' },
      { id: 'a2', role: 'assistant', preview: '답변 2' },
      { id: 'u2', role: 'user', preview: '다음 질문' },
    ]
    const groups = groupTurnItems(items)
    expect(groups.map((g) => g.key)).toEqual(['u1', 'u2'])
    expect(groups[0]!.replies.map((r) => r.id)).toEqual(['a1', 'a2'])
    expect(groups[1]!.replies).toEqual([])
  })
  it('사용자 없는 앞부분은 최상위 행으로 남긴다', () => {
    const groups = groupTurnItems([
      { id: 'a0', role: 'assistant', preview: '시작' },
      { id: 'u1', role: 'user', preview: '질문' },
    ])
    expect(groups[0]!.user).toBeNull()
    expect(groups[0]!.replies.map((r) => r.id)).toEqual(['a0'])
  })
})

describe('export turn tree', () => {
  it('사용자 메시지 아래 assistant 응답을 트리로 묶는다', () => {
    const groups = groupExportTurns([
      { id: 'u1', role: 'user', text: '질문' },
      { id: 'a1', role: 'assistant', text: '답변 1' },
      { id: 'a2', role: 'assistant', text: '답변 2' },
      { id: 'u2', role: 'user', text: '다음 질문' },
      { id: 'a3', role: 'assistant', text: '다음 답변' },
    ])
    expect(groups.map((g) => g.replies.length)).toEqual([2, 1])
    expect(buildTurnTreeText(groups)).toEqual([
      'You: 질문',
      '  ├ Assistant: 답변 1',
      '  └ Assistant: 답변 2',
      'You: 다음 질문',
      '  └ Assistant: 다음 답변',
    ])
  })
  it('사용자 없이 시작하는 메시지는 최상위로 유지한다', () => {
    const lines = buildTurnTreeText(groupExportTurns([
      { id: 'a0', role: 'assistant', text: '첫 줄' },
      { id: 'u1', role: 'user', text: '질문' },
    ]))
    expect(lines).toEqual(['Assistant: 첫 줄', 'You: 질문'])
  })
  it('여러 줄 응답은 들여쓰기를 유지한다', () => {
    const lines = buildTurnTreeText(groupExportTurns([
      { id: 'u1', role: 'user', text: '질문' },
      { id: 'a1', role: 'assistant', text: '한 줄\n두 줄' },
    ]))
    expect(lines).toEqual(['You: 질문', '  └ Assistant: 한 줄', '               두 줄'])
  })
})
