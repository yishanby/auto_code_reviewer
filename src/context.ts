import { createContext, useContext, type Dispatch, type SetStateAction } from 'react'
import type { DetailTab, Provider, Repository, WorkItem, Workspace } from './domain'

export type Page = 'desk' | 'rules' | 'repos'
export type Scope = 'mine' | 'reviews' | 'tasks'
export type Overlay =
  | { kind: 'details'; id: string; tab: DetailTab }
  | { kind: 'identity'; provider?: Provider }
  | { kind: 'history'; from?: WorkItem }
  | { kind: 'trees'; repo?: Repository; focus?: string }
  | { kind: 'path'; repo?: Repository }
  | { kind: 'manual' | 'activity' | 'simulate' | 'add-repo' | 'reset' }
  | null

interface AppController {
  state: Workspace
  now: number
  setState: Dispatch<SetStateAction<Workspace>>
  scope: Scope
  setScope: (scope: Scope) => void
  show: (overlay: Overlay) => void
  openItem: (item: WorkItem, tab?: DetailTab) => void
  pullTasks: (origin: Provider) => void
  tellCodex: (item: WorkItem, text: string, answering?: boolean) => void
  notify: (message: string) => void
  go: (page: Page) => void
}

export const AppContext = createContext<AppController | null>(null)

export function useApp() {
  const controller = useContext(AppContext)
  if (!controller) throw new Error('Missing AppContext')
  return controller
}

export function itemLink(item: WorkItem) {
  const address = new URL(window.location.href)
  address.search = ''
  if (address.protocol !== 'file:') address.searchParams.set('demo', '1')
  address.hash = ''
  address.searchParams.set('item', item.id)
  return 'url' in item && item.url ? item.url : address.href
}
