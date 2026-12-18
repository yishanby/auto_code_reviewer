import { updateReviewRules, type ReviewRuleAction } from '../shared/model'
import type { ReviewPass } from '../shared/review'
import { useApp } from './context'
import { activityFor, creators, identityFor, mine, people, replacePr, repoKey, reviewDecision, type PullRequest } from './domain'
import { AddReviewRule, ReviewRules } from './ReviewRules'

function useDemoRules() {
  const { state, setState, go, now } = useApp()
  const sources = state.connections.repos.map(repo => {
    const identity = identityFor(state.connections, repo)
    return {
      id: repoKey(repo), name: `${repo.namespace}/${repo.repo}`, provider: repo.provider,
      enabled: !!identity && state.rules.sources[repo.provider], canComment: false,
      authors: creators.filter(author => state.prs.some(pr => pr.author === author && repoKey(pr) === repoKey(repo)))
        .map(author => ({ value: author, label: people[author].name })),
    }
  })
  function change(project: string, author: string, action: ReviewRuleAction, passes?: ReviewPass[]) {
    setState(previous => {
      const rules = { ...previous.rules, reviewRules: updateReviewRules(previous.rules.reviewRules, project, author, action, passes) }
      let next = { ...previous, rules }
      if (action === 'configure') return next
      for (const pr of previous.prs) {
        if (repoKey(pr) !== project || pr.author !== author || pr.draft || mine(pr)) continue
        if (action === 'enable' ? pr.review && pr.review.phase !== 'skipped' : !pr.review?.automatic || pr.review.phase !== 'running') continue
        const review = reviewDecision(pr, rules, now)
        next = replacePr(next, { ...pr, review }, activityFor(pr, review.reason, 'review', now))
      }
      return next
    })
    return true
  }
  return { sources, rules: state.rules.reviewRules, change, connect: () => go('repos') }
}

export function DemoReviewRules() {
  return <ReviewRules {...useDemoRules()} />
}

export function DemoRuleAction({ pr, compact }: { pr: PullRequest; compact?: boolean }) {
  const props = useDemoRules()
  if (mine(pr) || pr.author === 'guest') return null
  return <AddReviewRule {...props} target={{ project: repoKey(pr), author: pr.author, number: pr.number }} compact={compact} />
}
