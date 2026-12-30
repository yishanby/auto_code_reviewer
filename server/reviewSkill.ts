import { readFileSync } from 'node:fs'

const skillPath = new URL('../.agents/skills/code-review/SKILL.md', import.meta.url)

let cachedSkill: string | undefined

export function stripFrontmatter(markdown: string) {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim()
}

export function codeReviewSkillBody() {
  if (cachedSkill === undefined) {
    cachedSkill = stripFrontmatter(readFileSync(skillPath, 'utf8'))
  }
  return cachedSkill
}
