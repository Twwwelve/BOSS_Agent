from typing import Literal
from pydantic import BaseModel, Field, model_validator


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
    # Exact source excerpts included verbatim in generated greeting.
    claims: list[str] = Field(default_factory=list)


class MessageEvent(BaseModel):
    kind: Literal['普通回复', '索要材料', '待回答问题', '面试邀请', '面试改期', '面试取消', '拒绝', '录用', '待确认']
    important: bool
    evidence: str
