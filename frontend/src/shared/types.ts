export type JobPreferences = {
  desired_roles: string[];
  cities: string[];
  industries: string[];
  job_type: '不限' | '全职' | '实习';
  salary_min: number;
  salary_max: number;
  salary_unit: 'monthly' | 'daily';
};

export type Profile = {
  id: string;
  name: string;
  text: string;
  education: number;
  skills?: string;
  projects?: string;
  resume_facts?: { engine?: string; education?: { value: string; quote: string } | null; skills: { value: string; quote: string }[]; projects: { value: string; quote: string }[] };
  greeting?: string;
  preferences?: JobPreferences;
  images: { id: string; name: string; url: string }[];
  confirmed: boolean;
  source?: 'DEMO' | 'UPLOAD';
  ocr_status?: 'pending' | 'running' | 'ready' | 'failed';
  ocr_error?: string;
  ocr_text?: string;
};

export type TaskConfig = {
  profile_id: string;
  limit: number;
  daily_limit: number;
  mode: 'MOCK';
  ai_mode: 'demo' | 'deepseek';
  greeting_mode: 'ai' | 'manual';
  manual_greeting: string;
  keyword: string;
  city: string;
  job_type: '全职' | '实习';
  education_min: number;
  salary_min: number;
  salary_max: number;
  fault: 'none' | 'image_failure' | 'receipt_lost' | 'unknown';
};

export type Task = {
  id: string;
  name: string;
  status: string;
  config: TaskConfig;
  success_count: number;
  error?: string;
};

export type Delivery = {
  id: string;
  task_id: string;
  job_id: string;
  title: string;
  company: string;
  status: string;
  assessment?: {
    grade: string;
    reason: string;
    evidence: { jd_quote: string; profile_quote: string }[];
    gaps: string[];
  };
  greeting?: string;
};

export type Action = {
  id: string;
  delivery_id: string;
  kind: string;
  seq: number;
  status: string;
  attempts: number;
  error?: string;
};

export type AgentEvent = {
  id: string;
  kind: string;
  text: string;
  important: boolean;
  created_at: string;
};

export type State = {
  greeting_preset?: { text: string; instructions: string };
  profiles: Profile[];
  tasks: Task[];
  deliveries: Delivery[];
  actions: Action[];
  events: AgentEvent[];
  calls: { operation: string; model: string; tokens: number; duration_ms: number; status: string }[];
  settings: { model: string; has_key: boolean };
  capabilities: { real_send: boolean; browser: boolean };
  active_task: string | null;
};
