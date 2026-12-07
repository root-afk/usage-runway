export type Spend = { t: number; tokens: number }
export type Reading = { t: number; kind: string; pct: number; resetsAt?: string }

declare module 'claude-code' {
  interface PluginState {
    'usage-runway': { spend: Shaped<Spend[]>; readings: Shaped<Reading[]>; barsHidden: boolean; settingsOpen: boolean; clock: string; zone: string; stamps: string; stampsAsked: boolean; stampClash: boolean }
  }
}
