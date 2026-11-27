from typing import Annotated, Literal
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator


class JobPreferences(BaseModel):
    model_config = ConfigDict(extra='forbid')
    desired_roles: list[Annotated[str, StringConstraints(min_length=1, max_length=80)]] = Field(default_factory=list, max_length=10)
    cities: list[Annotated[str, StringConstraints(min_length=1, max_length=40)]] = Field(default_factory=list, max_length=10)
    industries: list[Annotated[str, StringConstraints(min_length=1, max_length=80)]] = Field(default_factory=list, max_length=10)
    job_type: Literal['不限', '全职', '实习'] = '不限'
    salary_min: int = Field(default=0, ge=0, le=1_000_000, strict=True)
    salary_max: int = Field(default=0, ge=0, le=1_000_000, strict=True)
    salary_unit: Literal['monthly', 'daily'] = 'monthly'

    @field_validator('desired_roles', 'cities', 'industries', mode='before')
    @classmethod
    def clean_choices(cls, value):
        if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
            raise ValueError('求职偏好必须是文本列表')
        return list(dict.fromkeys(item.strip() for item in value if item.strip()))

    @model_validator(mode='after')
    def validate_salary(self):
        if self.salary_max and self.salary_max < self.salary_min:
            raise ValueError('期望薪资上限不能小于下限')
        return self


class ProfileUpdate(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    text: str = Field(min_length=1, max_length=30000)
    confirmed: bool
    education: int = Field(default=0, ge=0, le=4)
    skills: str = Field(default='', max_length=4000)
    greeting: str = Field(default='', max_length=2000)
    projects: str = Field(default='', max_length=12000)
    preferences: JobPreferences = Field(default_factory=JobPreferences)

    @field_validator('skills', mode='before')
    @classmethod
    def clean_skills(cls, value):
        return value.strip() if isinstance(value, str) else value


def profile_with_defaults(profile):
    """Expose optional fields on old records without rewriting stored history."""
    return {**profile, 'skills': profile.get('skills', ''),
            'preferences': JobPreferences.model_validate(profile.get('preferences', {})).model_dump()}


class TaskConfig(BaseModel):
    name: str = Field(default='我的投递任务', min_length=1, max_length=80)
    profile_id: str
    mode: Literal['MOCK'] = 'MOCK'
    ai_mode: Literal['demo', 'deepseek'] = 'demo'
    limit: int = Field(default=3, ge=1, le=1000)
    daily_limit: int = Field(default=10, ge=1, le=1000)
    keyword: str = Field(default='AI 应用开发', min_length=1, max_length=100)
    city: str = Field(default='', max_length=80)
    job_type: Literal['全职', '实习'] = '全职'
    salary_min: int = Field(default=15000, ge=0)
    salary_max: int = Field(default=25000, ge=0)
    greeting_mode: Literal['ai', 'manual'] = 'ai'
    manual_greeting: str = Field(default='', max_length=500)
    fault: Literal['none', 'image_failure', 'receipt_lost', 'unknown'] = 'none'

    @model_validator(mode='after')
    def validate_config(self):
        if self.salary_max and self.salary_max < self.salary_min:
            raise ValueError('薪资上限不能小于下限')
        if self.greeting_mode == 'manual' and not self.manual_greeting.strip():
            raise ValueError('手动招呼语不能为空')
        return self


class Evidence(BaseModel):
    jd_quote: str = Field(min_length=1)
    profile_quote: str = Field(min_length=1)


class Assessment(BaseModel):
    grade: Literal['高度匹配', '可以尝试', '不匹配', '信息不足']
    reason: str
    evidence: list[Evidence] = Field(default_factory=list)
    gaps: list[str] = Field(default_factory=list)


class Greeting(BaseModel):
    text: str = Field(min_length=1, max_length=300)
    # Exact source excerpts supporting naturally paraphrased facts.
    claims: list[str] = Field(default_factory=list)


class MessageEvent(BaseModel):
    kind: Literal['普通回复', '索要材料', '待回答问题', '面试邀请', '面试改期', '面试取消', '拒绝', '录用', '待确认']
    important: bool
    evidence: str
