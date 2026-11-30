// Eight basic states; source and attribution: resources/mobile-pet/dsh-source.
export type PetVideoAction = { id: string; label: string; group: string; video: string; repeats: number; randomWeight: number; bounds: number[] };
export const petActions: PetVideoAction[] = [
  {
    "id": "idle",
    "label": "待机呼吸休闲",
    "group": "待机",
    "video": "/static/mobile-pet/video/idle.mp4",
    "repeats": 0,
    "randomWeight": 100,
    "bounds": [
      187,
      190,
      258,
      290
    ]
  },
  {
    "id": "a-c2d68dc892ec",
    "label": "工作状态-原地踱步张望",
    "group": "工作状态",
    "video": "/static/mobile-pet/video/a-c2d68dc892ec.mp4",
    "repeats": 1,
    "randomWeight": 0,
    "bounds": [
      176,
      173,
      272,
      308
    ]
  },
  {
    "id": "a-119643dbc33b",
    "label": "工作状态-思考冒泡",
    "group": "工作状态",
    "video": "/static/mobile-pet/video/a-119643dbc33b.mp4",
    "repeats": 1,
    "randomWeight": 0,
    "bounds": [
      176,
      183,
      268,
      297
    ]
  },
  {
    "id": "a-fdfe67146856",
    "label": "工作状态-忙碌点按",
    "group": "工作状态",
    "video": "/static/mobile-pet/video/a-fdfe67146856.mp4",
    "repeats": 1,
    "randomWeight": 0,
    "bounds": [
      169,
      140,
      285,
      339
    ]
  },
  {
    "id": "a-c4f9fb775fc2",
    "label": "点击回应-开心跃动",
    "group": "点击回应",
    "video": "/static/mobile-pet/video/a-c4f9fb775fc2.mp4",
    "repeats": 1,
    "randomWeight": 0,
    "bounds": [
      175,
      148,
      292,
      335
    ]
  },
  {
    "id": "a-27eea788c037",
    "label": "工作状态-雀跃庆祝",
    "group": "工作状态",
    "video": "/static/mobile-pet/video/a-27eea788c037.mp4",
    "repeats": 1,
    "randomWeight": 0,
    "bounds": [
      164,
      148,
      316,
      332
    ]
  },
  {
    "id": "a-e2f75af4e38e",
    "label": "工作状态-垂头叹气冒汗",
    "group": "工作状态",
    "video": "/static/mobile-pet/video/a-e2f75af4e38e.mp4",
    "repeats": 1,
    "randomWeight": 0,
    "bounds": [
      151,
      180,
      284,
      299
    ]
  },
  {
    "id": "a-cf54999a72f4",
    "label": "碎碎念-发呆碎碎念",
    "group": "碎碎念",
    "video": "/static/mobile-pet/video/a-cf54999a72f4.mp4",
    "repeats": 1,
    "randomWeight": 0,
    "bounds": [
      196,
      180,
      245,
      300
    ]
  }
];
