export interface Operations {
  infra?: {
    at:number; stale:boolean; issues:string[]; cpu:number; ram:number; threshold:number; cooldown:number; max:number;
    gpu:{name:string;busy:number|null}[];
    storage:{mount:string;totalKiB:number;freeKiB:number}[];
    disks:{name:string;status:string;temp?:string;numErrors?:string}[];
    containers:{name:string;state:string;health:string;http:number;mode:string;failures:number;result:string;
      cpu:string|null;memory:string|null;logs:Record<string,number>|null}[];
  };
  tasks: { label: string; link: string }[];
  jobs: { name: string; minutes: number; running: boolean; history: { at: string; ok: boolean; duration: number }[] }[];
  deliveries: { id: number; user_id: number; status: string; attempts: number; updated: number; due: number }[];
  backups: string[];
  lastBackup?: string;
  failedDeliveries: number;
  fallback: string;
  providers: { id: string; name: string; active: boolean }[];
  audit?: { disks: string[]; findings: string[]; count: number; at: number };
}

export interface Simulation {
  provider: string;
  answer: string;
  calls: { name: string; arguments: string }[];
}
