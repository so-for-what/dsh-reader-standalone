/**
 * Regression tests for the AI sidebar "regenerate" history slicing.
 *
 * `historyBeforeTurn` is the seed used when re-streaming the most recent
 * answer in place: the model must see every earlier Q&A turn but NEVER the
 * round being regenerated itself — otherwise a transient API error would feed
 * the (empty) failed answer and its duplicate question back to the model, and
 * a regenerate would silently behave like a follow-up round instead of "the
 * same question, answered again".
 */
import { describe, expect, it } from 'vitest'
import { historyBeforeTurn } from '../src/client/components/AiSidebar.tsx'
import type { AiChatTurn } from '../src/client/ai-chat-persist.ts'

function scope(id: string): AiChatTurn {
  return { id, kind: 'scope', text: `原文${id}` }
}
function question(id: string, text = `问题 ${id}`): AiChatTurn {
  return { id, kind: 'question', text }
}
function answer(id: string, text = `回答 ${id}`): AiChatTurn {
  return { id, kind: 'answer', text }
}

describe('historyBeforeTurn', () => {
  it('drops the regenerated round itself (scope/question/answer) and everything after it', () => {
    const turns: AiChatTurn[] = [
      scope('s1'), question('q1'), answer('a1'),
      scope('s2'), question('q2'), answer('a2'),
    ]
    expect(historyBeforeTurn(turns, 'a2')).toEqual([
      { role: 'user', content: '问题 q1' },
      { role: 'assistant', content: '回答 a1' },
    ])
  })

  it('regenerating the first round yields an empty history', () => {
    const turns: AiChatTurn[] = [scope('s1'), question('q1'), answer('a1')]
    expect(historyBeforeTurn(turns, 'a1')).toEqual([])
  })

  it('keeps scope turns out of the replayed history and drops the whole middle round', () => {
    const turns: AiChatTurn[] = [
      scope('s1'), question('q1'), answer('a1'),
      scope('s2'), question('q2'), answer('a2', ''), // failed round being regenerated
      scope('s3'), question('q3'), // next round, answered later
    ]
    // Regenerating the failed second answer: history is only the first round —
    // q2 (the duplicate of the question being re-asked) and empty a2 are gone.
    expect(historyBeforeTurn(turns, 'a2')).toEqual([
      { role: 'user', content: '问题 q1' },
      { role: 'assistant', content: '回答 a1' },
    ])
  })

  it('caps the history at the same limit as the normal run path', () => {
    const turns: AiChatTurn[] = [scope('s0')]
    for (let i = 1; i <= 20; i += 1) {
      turns.push(question(`q${i}`, `问题 ${i}`), answer(`a${i}`, `回答 ${i}`))
    }
    // Not found: falls back to the whole thread, capped to the last 12 Q&A turns.
    const history = historyBeforeTurn(turns, 'missing-id')
    expect(history.length).toBe(12)
    expect(history[0]).toEqual({ role: 'user', content: '问题 15' })
    expect(history[history.length - 1]).toEqual({ role: 'assistant', content: '回答 20' })
  })

  it('falls back to the whole thread when the turn id is not found', () => {
    const turns: AiChatTurn[] = [
      scope('s1'), question('q1'), answer('a1'),
      scope('s2'), question('q2'), answer('a2', ''), // failed answer, content wiped
    ]
    expect(historyBeforeTurn(turns, 'missing-id')).toEqual([
      { role: 'user', content: '问题 q1' },
      { role: 'assistant', content: '回答 a1' },
      { role: 'user', content: '问题 q2' },
      { role: 'assistant', content: '' },
    ])
  })
})
