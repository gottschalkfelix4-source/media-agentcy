export interface Operations {
  tasks: { label: string; link: string }[];
  jobs: { name: string; minutes: number; running: boolean; history: { at: string; ok: boolean; duration: number }[] }[];
  deliveries: { id: number; user_id: number; status: string; attempts: number; updated: number; due: number }[];
  backups: string[];
  fallback: string;
  providers: { id: string; name: string; active: boolean }[];
  audit?: { disks: string[]; findings: string[]; count: number; at: number };
}

export interface Simulation {
  provider: string;
  answer: string;
  calls: { name: string; arguments: string }[];
}
