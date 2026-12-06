import { describe, expect, it } from 'vitest'
import { delegatedPlan, directPlan } from '../batch-plan.js'

describe('direct image model: count intended deliverables, not inputs or subjects', () => {
  it.each([
    ['在出两个 连贯动作的 老人吧可乐放下 然后 走过来 两个画面', 2, true],
    ['再出两个连贯动作的画面：老人把可乐放下，然后走过来。', 2, true],
    ['老人把可乐放下，然后走过来，两个画面。', 2, true],
    ['生成两张小猫图', 2, false],
    ['给我三张不同的图', 3, false],
    ['老人放下可乐，三个独立画面。', 3, false],
    ['Generate three consecutive images: a bottle drops, then a man walks, then he stops.', 3, true],
    ['Draw two people seated in a fishing boat.', 1, false],
    ['再画两个老人一起走过来', 1, false],
    ['小猫坐在两张桌子旁边', 1, false],
    ['参考两张图，生成一张三格漫画，包含三帧画面', 1, false],
    ['参考两张图，将杯子摆在小猫旁边。', 1, false],
    ['Use three reference images to draw a cat', 1, false],
    ['画一张图，有三张照片挂在墙上', 1, false]
  ] as const)('%s', (prompt, count, sequence) => {
    const frames = directPlan(prompt)
    expect(frames).toHaveLength(count)
    expect(frames.map((f) => !!f.useLastImage)).toEqual(Array.from({ length: count }, (_, i) => i > 0 && sequence))
    if (count === 1) expect(frames[0].prompt).toBe(prompt)
  })
  it.each([
    ['参考刚才那张原图，再画两个连续画面', true],
    ['参考上一张原图，再出两个连贯动作的画面', true],
    ['不要参考上一张图，画一张新的', false],
    ['老人放下可乐，然后走过来，两个画面', false],
    ['Use the previous image to generate two consecutive images', true],
    ['给我三个老人，别用上一张图片', false]
  ] as const)('%s: only explicit prior-image references', (prompt, expected) =>
    expect(!!directPlan(prompt)[0].useLastImage).toBe(expected)
  )
  it('honors explicit direct controls and never executes a batch over three', () => {
    expect(directPlan('小猫钓鱼', { count: 3, mode: 'independent' }).map((f) => f.useLastImage)).toEqual([
      undefined,
      undefined,
      undefined
    ])
    expect(() => directPlan('画四张小猫图')).toThrow('最多 3')
    expect(() => delegatedPlan({ frames: Array(4).fill({ prompt: '猫' }) })).toThrow('最多生成 3')
  })

  it('validates referencePaths on single and batched delegated plans and rejects remote or mixed inputs', () => {
    expect(delegatedPlan({ prompt: '画角色转身', referencePaths: ['  .ae/attachments/sheet.png  '] })).toEqual({
      frames: [{ prompt: '画角色转身', referencePaths: ['.ae/attachments/sheet.png'] }],
      only: false,
    })
    expect(delegatedPlan({
      frames: [
        { prompt: '第一帧', referencePaths: ['refs/hero.png'] },
        { prompt: '第二帧', useLastImage: true, referencePaths: ['refs/hero.png', 'refs/prop.webp'] },
      ],
      onlyRequestedDeliverable: true,
    })).toEqual({
      frames: [
        { prompt: '第一帧', referencePaths: ['refs/hero.png'] },
        { prompt: '第二帧', useLastImage: true, referencePaths: ['refs/hero.png', 'refs/prop.webp'] },
      ],
      only: true,
    })
    expect(() => delegatedPlan({ prompt: '猫', referencePaths: ['https://example.com/cat.png'] })).toThrow('不支持远程 URL')
    expect(() => delegatedPlan({ prompt: '猫', referencePaths: ['data:image/png;base64,AA=='] })).toThrow('不支持远程 URL')
    expect(() => delegatedPlan({ prompt: '猫', referencePaths: ['1.png', '2.png', '3.png', '4.png', '5.png'] })).toThrow('最多指定 4')
    expect(() => delegatedPlan({ frames: [{ prompt: '猫' }], referencePaths: ['1.png'] })).toThrow('不要与单图参数混用')
  })
})
