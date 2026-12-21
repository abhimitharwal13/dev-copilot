import { describe, expect, it } from 'vitest'
import { highlightCode, languageFor } from '../src/renderer/src/highlight'

const JAVA = `class Solution {
    // Approach: one pass with a hash map. Time: O(n) Space: O(n)
    public int[] twoSum(int[] nums, int target) {
        Map<Integer, Integer> seen = new HashMap<>();
        for (int i = 0; i < nums.length; i++) {
            // Hint: look up the complement before inserting, so i is never paired with itself
            int need = target - nums[i];
        }
        return new int[0];
    }
}`

describe('highlightCode', () => {
  it('colours Java keywords, comments and marks Hint lines', () => {
    const html = highlightCode(JAVA, 'java')
    expect(html).toContain('<span class="hljs-keyword">class</span>')
    expect(html).toContain('<span class="hljs-comment">// Approach')
    expect(html).toContain('<span class="code-hint"><b>Hint:</b> look up the complement before inserting, so i is never paired with itself</span>')
    // Generics are escaped, never raw HTML.
    expect(html).toContain('&lt;Integer, Integer&gt;')
    expect(html).not.toContain('<Integer')
  })

  it('marks Python # Hint comments and only inside comments', () => {
    const html = highlightCode('s = "Hint: not a comment"\n# Hint: two pointers', 'py')
    expect(html.match(/code-hint/g)).toHaveLength(1)
    expect(html).toContain('<span class="code-hint"><b>Hint:</b> two pointers</span>')
  })

  it('marks Hint in comments that also hold a nested tag (TODO:, @param)', () => {
    const py = highlightCode('# TODO: Hint: try two pointers\nx = 1', 'python')
    expect(py).toContain('<span class="code-hint"><b>Hint:</b> try two pointers</span>')
    const java = highlightCode('/**\n * @param nums Hint: unsorted input\n */\nint x;', 'java')
    expect(java).toContain('<span class="code-hint"><b>Hint:</b> unsorted input</span>')
    expect(java).toContain('<span class="hljs-type">int</span>')
  })

  it('maps fence aliases and escapes unknown languages', () => {
    expect(languageFor('C++')).toBe('cpp')
    expect(languageFor('c#')).toBe('csharp')
    expect(languageFor('text')).toBeUndefined()
    expect(highlightCode('<b>x</b> & y', 'text')).toBe('&lt;b&gt;x&lt;/b&gt; &amp; y')
  })
})
