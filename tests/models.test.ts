import { describe, expect, it } from 'vitest'
import { mergeDeviceRows, parseDeviceReportCsv, UNKNOWN_DEVICE_NAME } from '../server/huawei-models'

const HEADER = '机型,有效曝光次数,总下载成功次数,更新下载成功次数,新下载成功次数'

describe('华为鸿蒙机型报表', () => {
  it('解析机型名中的未转义引号、空机型和千分位', () => {
    const rows = parseDeviceReportCsv([
      HEADER,
      'HUAWEI MATEPAD 11.5"S,100,"1,002",900,102',
      ' ,20,3,2,1',
    ].join('\n'))
    expect(rows).toEqual([
      { deviceName: 'HUAWEI MATEPAD 11.5"S', newDownloads: 102, updateDownloads: 900, totalDownloads: 1002 },
      { deviceName: UNKNOWN_DEVICE_NAME, newDownloads: 1, updateDownloads: 2, totalDownloads: 3 },
    ])
  })

  it('同一机型跨日期分段时三项计数相加，并拒绝不合法合计', () => {
    const merged = mergeDeviceRows([
      [{ deviceName: 'Mate 60', newDownloads: 3, updateDownloads: 2, totalDownloads: 5 }],
      [{ deviceName: 'Mate 60', newDownloads: 4, updateDownloads: 6, totalDownloads: 10 }],
    ])
    expect(merged).toEqual([
      { deviceName: 'Mate 60', newDownloads: 7, updateDownloads: 8, totalDownloads: 15 },
    ])
    expect(() => parseDeviceReportCsv(`${HEADER}\nMate 60,1,7,2,3\n`)).toThrow(/不等于/)
    expect(() => parseDeviceReportCsv('机型,总下载成功次数\nMate 60,1\n')).toThrow(/缺少列/)
  })
})
