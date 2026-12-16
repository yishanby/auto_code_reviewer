import type { Project, Settings } from '../../shared/model'
import type { PlatformClient } from './api'
import { github } from './github'
import { azure } from './azure'

export type ClientFactory = (project: Project, settings: Settings) => PlatformClient

export const clientFor: ClientFactory = (project, settings) => {
  if (project.platform === 'github') return github(project, settings)
  if (project.platform === 'azure') return azure(project, settings)
  throw new Error('本地项目不使用远端接口。')
}
