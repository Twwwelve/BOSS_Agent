import type { JobPreferences, Profile } from '../../shared/types';

export type PreferenceForm = Omit<JobPreferences, 'desired_roles' | 'cities' | 'industries'> & {
  desired_roles: string;
  cities: string;
  industries: string;
};

export function preferenceForm(profile?: Pick<Profile, 'preferences'>): PreferenceForm {
  const value = profile?.preferences;
  return {
    desired_roles: value?.desired_roles?.join('，') || '',
    cities: value?.cities?.join('，') || '',
    industries: value?.industries?.join('，') || '',
    job_type: value?.job_type || '不限',
    salary_min: value?.salary_min || 0,
    salary_max: value?.salary_max || 0,
    salary_unit: value?.salary_unit || 'monthly',
  };
}

function entries(value: string) {
  return [...new Set(value.split(/[,，、;；\n]/).map(item => item.trim()).filter(Boolean))];
}

export function preferenceValues(form: PreferenceForm): JobPreferences {
  return { ...form, desired_roles: entries(form.desired_roles), cities: entries(form.cities), industries: entries(form.industries) };
}

export function preferenceError(form: PreferenceForm) {
  const value = preferenceValues(form);
  for (const [key, label, length] of [['desired_roles', '期望岗位', 80], ['cities', '期望城市', 40], ['industries', '期望行业', 80]] as const) {
    if (value[key].length > 10) return `${label}最多填写 10 项。`;
    if (value[key].some(item => item.length > length)) return `${label}每项最多 ${length} 字。`;
  }
  if (![value.salary_min, value.salary_max].every(number => Number.isInteger(number) && number >= 0 && number <= 1000000)) return '薪资请填写 0–1000000 的整数。';
  if (value.salary_max > 0 && value.salary_max < value.salary_min) return '期望薪资上限不能低于下限。';
  return '';
}

export function preferenceSummary(value?: Partial<JobPreferences> & { city?: string }) {
  if (!value) return '不限';
  const cities = value.cities?.length ? value.cities : value.city ? [value.city] : [];
  const unit = value.salary_unit === 'daily' ? '元/天' : '元/月';
  const salary = value.salary_min && value.salary_max ? `${value.salary_min}–${value.salary_max} ${unit}`
    : value.salary_min ? `${value.salary_min} ${unit}起` : value.salary_max ? `期望上限 ${value.salary_max} ${unit}` : '';
  return [value.job_type !== '不限' && value.job_type, value.desired_roles?.join(' / '), cities.join(' / '), value.industries?.join(' / '), salary].filter(Boolean).join(' · ') || '不限';
}

export default function PreferencesFields({ value, onChange, prefix = '', disabled = false }: {
  value: PreferenceForm;
  onChange: (next: PreferenceForm) => void;
  prefix?: string;
  disabled?: boolean;
}) {
  const set = <K extends keyof PreferenceForm>(key: K, next: PreferenceForm[K]) => onChange({ ...value, [key]: next });
  return <fieldset className="preference-fields" disabled={disabled}>
    <div className="form-row">
      <label className="field">{prefix}期望岗位<input value={value.desired_roles} onChange={event => set('desired_roles', event.target.value)} placeholder="AI 应用开发，后端开发" maxLength={900} /></label>
      <label className="field">{prefix}期望行业<input value={value.industries} onChange={event => set('industries', event.target.value)} placeholder="人工智能，互联网" maxLength={900} /></label>
    </div>
    <div className="form-row">
      <label className="field">{prefix}期望城市<input value={value.cities} onChange={event => set('cities', event.target.value)} placeholder="广州，深圳；留空不限" maxLength={500} /></label>
      <label className="field">{prefix}工作类型<select value={value.job_type} onChange={event => set('job_type', event.target.value as PreferenceForm['job_type'])}><option>不限</option><option>全职</option><option>实习</option></select></label>
    </div>
    <div className="preference-salary-row">
      <label className="field">{prefix}期望薪资下限<input type="number" min={0} max={1000000} step={1} value={value.salary_min || ''} onChange={event => set('salary_min', Number(event.target.value))} placeholder="不限" /></label>
      <label className="field">{prefix}期望薪资上限<input type="number" min={0} max={1000000} step={1} value={value.salary_max || ''} onChange={event => set('salary_max', Number(event.target.value))} placeholder="不限" /></label>
      <label className="field">{prefix}薪资单位<select value={value.salary_unit} onChange={event => set('salary_unit', event.target.value as PreferenceForm['salary_unit'])}><option value="monthly">元/月</option><option value="daily">元/天</option></select></label>
    </div>
    <p className="preference-note">多项用逗号分隔，留空不限；薪资上限仅记录，不排除更高薪岗位。</p>
  </fieldset>;
}
