export type ReviewAction = 'save' | 'execute' | 'fresh' | 'revise' | 'export' | 'back'

export interface ReviewData {
  title: string
  revision: number
  body: string
  approved: boolean
}
