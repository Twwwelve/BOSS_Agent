"""Optional manual feedback; never learns from model guesses or send failures."""
import json
import re
from typing import Literal
from pydantic import BaseModel, Field, model_validator
from backend.persistence.storage import now

Reason = Literal['不接受大小周', '不接受频繁出差', '岗位方向不合适', '薪资不合适', '工作地点不合适', '其他']


class ScreeningReview(BaseModel):
    confirmed: Literal[True]
    decision: Literal['approve', 'reject'] = 'approve'
    reasons: list[Reason] = Field(default_factory=list, max_length=6)
    other_reason: str = Field(default='', max_length=500)

    @model_validator(mode='after')
    def validate_reason(self):
        self.reasons = list(dict.fromkeys(self.reasons))
        self.other_reason = self.other_reason.strip()
        if '其他' in self.reasons and not self.other_reason:
            raise ValueError('选择其他时请填写原因')
        if self.decision == 'approve' and (self.reasons or self.other_reason):
            raise ValueError('通过操作不接受拒绝原因')
        if self.other_reason and '其他' not in self.reasons:
            raise ValueError('请先选择其他原因')
        return self


def save_feedback(store, row, job, body, db):
    # No reason means no learned example; do not guess the user's motivation.
    if not body.reasons:
        return None
    jd = job.get('jd', '')
    signals = []
    if re.search(r'大小周|单双休', jd): signals.append('大小周')
    if re.search(r'频繁出差|长期出差|经常出差', jd): signals.append('频繁出差')
    result = {'id': row['id'], 'profile_id': row['profile_id'], 'job_id': row['job_id'],
        'decision': 'reject', 'reasons': body.reasons, 'other_reason': body.other_reason,
        'context': {'title': job.get('title', ''), 'signals': signals}, 'created_at': now(), 'source': 'manual'}
    return store.put('boss_review_feedback', result, db)


def feedback_examples(store, profile_id):
    if not profile_id: return []
    with store.tx() as db:
        return [json.loads(raw) for raw, in db.execute("SELECT body FROM objects WHERE kind='boss_review_feedback' AND json_extract(body,'$.profile_id')=? ORDER BY rowid DESC LIMIT 8", (profile_id,))]
