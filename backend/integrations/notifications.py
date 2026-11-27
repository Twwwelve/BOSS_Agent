"""Best-effort Windows toast; message center remains the durable source of truth."""
import os


def toast(kind):
    if os.name != 'nt' or os.environ.get('BOSS_AGENT_NOTIFICATIONS')!='1':
        return False
    try:
        from winotify import Notification
        # Never interpolate remote chat content into a toast command.
        Notification(app_id='BOSS Agent',title='BOSS Agent 有待处理事项',
                     msg='请打开本地应用的消息中心查看详情。',duration='short').show()
        return True
    except Exception:
        return False
