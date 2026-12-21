export type ReviewAction = 'save' | 'execute' | 'fresh' | 'revise' | 'export' | 'back'

export interface ReviewDecision {
  id: string
  text: string
}

export interface ReviewTaskDetail {
  revision: number
  counts: {
    constraints: number
    suggestions: number
    acceptance: number
  }
}

export interface ReviewTask {
  id: string
  title: string
  goal?: string
  dependsOn: string[]
  detail?: ReviewTaskDetail
}

export interface ReviewData {
  title: string
  revision: number
  goal: string
  body: string
  decisions: ReviewDecision[]
  tasks: ReviewTask[]
  acceptance: string[]
  changes: string[]
  approved: boolean
}
