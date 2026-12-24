import React, { useState } from 'react'
import { Input, Segmented, Tooltip, App, Button } from 'antd'
import { ThunderboltOutlined, KeyOutlined } from '@ant-design/icons'
import { useSettings } from './useSettings'
import { settingsApi } from '@core/api'
import { useSessionStore } from '@core/store/session'
import styles from './SettingsLayout.module.css'

type OSMMode = 'off' | 'balanced'
const MODES: OSMMode[] = ['off', 'balanced']

const MODE_LABELS: Record<OSMMode, string> = {
  off: '低耗',
  balanced: '均衡',
}

const MODE_TOOLTIPS: Record<OSMMode, string> = {
  off: '仅核心工具（读写/记忆/搜索/任务/技能/交互）；数值保守；24×7 常驻安全。',
  balanced: '全量工具可用；数值 ×2；适合日常工程任务。',
}

/** 访问凭据（AUTH_ENABLED=true 时管理类操作需要） */
function AccessKeySection() {
  const { message } = App.useApp()
  const [key, setKey] = useState(() => {
    try { return localStorage.getItem('api_key') ?? '' } catch { return '' }
  })
  const [saving, setSaving] = useState(false)

  const save = async () => {
    setSaving(true)
    try {
      if (key.trim()) localStorage.setItem('api_key', key.trim())
      else localStorage.removeItem('api_key')
      message.success(key.trim() ? '访问密钥已保存，管理类操作即刻生效' : '已清除访问密钥')
    } catch { message.error('保存失败（localStorage 不可用）') }
    finally { setSaving(false) }
  }

  return (
    <div className={styles.section}>
      <div className={styles.sectionTitle}>访问凭据</div>
      <div className={styles.card}>
        <div className={styles.settingItem}>
          <div className={styles.itemInfo}>
            <div className={styles.itemTitle}>Access Key <KeyOutlined /></div>
            <div className={styles.itemDescription}>
              服务器开启 AUTH_ENABLED 时，管理类操作（技能管理/导入等）需携带访问密钥。
              密钥由部署管理员通过 POST /auth/user 注册后颁发；本地开发（AUTH_ENABLED=false）无需填写
            </div>
          </div>
          <div className={styles.itemControls}>
            <div className={styles.controlRow}>
              <Input.Password
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder="粘贴部署管理员颁发的 Access Key"
                style={{ width: 260, background: '#2d2d2d', border: '1px solid #444' }}
              />
              <Button loading={saving} onClick={save}>{key ? '保存' : '清除'}</Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export default function GeneralSettings() {
  useSettings()
  const { osmMode, setOsmMode } = useSessionStore()
  const { message } = App.useApp()

  const currentMode = osmMode

  const persistMode = async (mode: OSMMode) => {
    const prev = currentMode
    setOsmMode(mode)
    try {
      await settingsApi.update({ OSM_MODE: mode })
      message.success(`已切换到 ${MODE_LABELS[mode]} 模式`)
    } catch {
      message.error('保存失败，请重试')
      setOsmMode(prev)
    }
  }

  const onModeChange = (v: string | number) => {
    const next = String(v) as OSMMode
    if (next === currentMode) return
    void persistMode(next)
  }

  return (
    <div className={styles.settingsContainer}>
      {/* ── OSM 模式 ── */}
      <div className={styles.section}>
        <div className={styles.sectionTitle}>
          <ThunderboltOutlined
            style={{ marginRight: 6, color: currentMode === 'off' ? '#888' : '#f0c040' }}
          />
          OSM 能力档位
        </div>
        <div className={styles.card}>
          <div className={styles.settingItem}>
            <div className={styles.itemInfo}>
              <div className={styles.itemTitle}>当前模式</div>
              <div className={styles.itemDescription}>
                选择本节点的默认能力档位。悬停每档查看含义。
              </div>
            </div>
            <div className={styles.itemControls}>
              <Segmented
                value={currentMode}
                onChange={onModeChange}
                options={MODES.map(m => ({
                  label: (
                    <Tooltip title={MODE_TOOLTIPS[m]} placement="top">
                      <span>{MODE_LABELS[m]}</span>
                    </Tooltip>
                  ),
                  value: m,
                }))}
              />
            </div>
          </div>
        </div>
      </div>

      {/* ── 访问凭据 ── */}
      <AccessKeySection />

      {/* ── 界面设置 ── */}
      <div className={styles.section}>
        <div className={styles.sectionTitle}>界面设置</div>
        <div className={styles.card}>
          <div className={styles.settingItem}>
            <div className={styles.itemInfo}>
              <div className={styles.itemTitle}>显示语言</div>
              <div className={styles.itemDescription}>选择控制台界面的显示语言</div>
            </div>
            <div className={styles.itemControls}>
              <div className={styles.controlRow}>
                <Input value="中文 (简体)" disabled style={{ width: 120, background: '#2d2d2d', border: '1px solid #444' }} />
              </div>
            </div>
          </div>

          <div className={styles.settingItem}>
            <div className={styles.itemInfo}>
              <div className={styles.itemTitle}>主题风格</div>
              <div className={styles.itemDescription}>当前使用 VS Code 风格的主题</div>
            </div>
            <div className={styles.itemControls}>
              <div className={styles.controlRow}>
                <Input value="VS Code Dark+" disabled style={{ width: 120, background: '#2d2d2d', border: '1px solid #444' }} />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
