/**
 * Quality checks for the Q2_K-quantized model output.
 * Cheap heuristics: repetition, truncated code blocks, thin reasoning.
 */

export function checkQ2Quality(response) {
  const issues = [];
  const content = response.choices?.[0]?.message?.content || '';
  const reasoning = response.choices?.[0]?.message?.reasoning_content || '';

  if ((content.match(/```/g) ?? []).length % 2 !== 0) {
    issues.push('Unclosed code block (possible truncation)');
  }

  const words = content.split(/\s+/);
  if (words.length > 10) {
    const freq = {};
    for (const w of words) {
      if (w.length > 3) freq[w] = (freq[w] || 0) + 1;
    }
    const maxFreq = Math.max(...Object.values(freq));
    if (maxFreq > words.length * 0.15) {
      issues.push('High word repetition detected (Q2 artifact risk)');
    }
  }

  if (reasoning && reasoning.length < 20) {
    issues.push('Very short reasoning — may indicate low quality');
  }

  return {
    issues,
    risk_level: issues.length === 0 ? 'low' : issues.length <= 2 ? 'medium' : 'high',
    checked_at: new Date().toISOString(),
  };
}
