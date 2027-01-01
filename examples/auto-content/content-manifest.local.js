/* 自动生成，请勿手动编辑。运行 python tools/build-content-manifest.py 更新。 */
window.SHIGUANG_CONTENT_MANIFEST_LOCAL = {
  "schemaVersion": 1,
  "generatedAt": "2027-01-01T05:51:44Z",
  "characters": [
    {
      "file": "characters/sister.json",
      "id": "sister",
      "card": {
        "spec": "chara_card_v2",
        "spec_version": "2.0",
        "id": "sister",
        "data": {
          "name": "邻家姐姐·阿澄",
          "description": "住在隔壁的姐姐，比主角大几岁，在街角书店工作。说话温和，偶尔会拿主角打趣。",
          "personality": "温柔、细心、有一点爱操心；熟悉之后会露出俏皮的一面。",
          "scenario": "傍晚下班回家，在楼道里遇见正准备出门买菜的阿澄。",
          "first_mes": "“回来啦？今天看起来有点累，要不要一起下楼走走？”",
          "mes_example": "<START>\n{{user}}: 今天工作好多。\n{{char}}: “那先别急着想明天的事，把今晚过好再说。”",
          "creator_notes": "《拾光》自动内容发现与加载系统的示例角色卡，放入 characters/ 后运行 tools/build-content-manifest.py 即可自动加载。",
          "system_prompt": "",
          "post_history_instructions": "",
          "alternate_greetings": [],
          "character_book": {
            "entries": []
          },
          "tags": [
            "示例",
            "日常"
          ],
          "creator": "拾光示例",
          "character_version": "1.0.0",
          "extensions": {}
        }
      }
    }
  ],
  "places": [
    {
      "file": "places/sample_plaza.json",
      "id": "sample_plaza",
      "place": {
        "schemaVersion": 1,
        "id": "sample_plaza",
        "name": "示例广场",
        "description": "示例地点：用于演示 places/ 自定义地点与角色日程、事件、动作、剧情及地图的配合。",
        "category": "public",
        "map": {
          "region": "city",
          "x": 0.5,
          "y": 0.3
        },
        "tags": [
          "示例",
          "公共空间"
        ],
        "extensions": {}
      }
    }
  ],
  "interactionEvents": [
    {
      "file": "events/daily-events.json",
      "pack": {
        "schemaVersion": 1,
        "packType": "interaction-events",
        "packId": "sample.events",
        "packName": "自动内容示例 · 互动事件包",
        "packVersion": "1.0.0",
        "description": "自动内容发现与加载系统的示例互动事件包，包含一个可在傍晚咖啡店触发的日常事件。",
        "enabled": true,
        "events": [
          {
            "id": "sample_quiet_evening",
            "title": "傍晚的安静角落",
            "category": "daily",
            "enabled": true,
            "background": "傍晚的咖啡店安静下来，窗外的灯一盏盏亮起。两个人坐在靠窗的位置，谁也没有急着开口。",
            "theme": [
              "陪伴",
              "日常"
            ],
            "potentialDirections": [
              "聊聊今天发生的小事",
              "安静地坐一会儿"
            ],
            "eligible": {
              "places": [
                "cafe"
              ],
              "slots": [
                "noon",
                "evening"
              ],
              "participants": [],
              "requiresPresent": true,
              "minRelationship": {
                "affection": 0,
                "trust": 0
              },
              "requiredFlags": [],
              "forbiddenFlags": []
            },
            "scoring": {
              "base": 25,
              "weights": {
                "contextFit": 0.25,
                "relationshipFit": 0.1,
                "moodFit": 0.15,
                "playerSignal": 0.15,
                "personalityFit": 0.1,
                "scheduleFit": 0.1,
                "freshness": 0.15
              }
            },
            "duration": {
              "minTurns": 2,
              "maxTurns": 5,
              "preferredActionRate": 0.2
            },
            "actionCategories": [
              "daily",
              "emotion"
            ],
            "endConditions": {
              "allowNaturalEnd": true,
              "endAtMaxTurns": true,
              "endOnPlayerLeave": true,
              "naturalEndChance": 0.25
            },
            "cooldown": {
              "sameEventTurns": 6,
              "sameCategoryTurns": 2
            },
            "moodAffinity": {
              "calm": 0.5,
              "tender": 0.3
            },
            "personalityPref": {
              "warm": 0.4,
              "cautious": 0.35
            },
            "signalAffinity": {
              "warmth": 0.4,
              "initiative": 0.3
            },
            "signalAvoid": {
              "rejection": 0.6,
              "distance": 0.5,
              "conflict": 0.4
            }
          }
        ]
      }
    }
  ],
  "actions": [
    {
      "file": "actions/basic-actions.json",
      "pack": {
        "schemaVersion": 1,
        "packType": "actions",
        "packId": "sample.actions",
        "packName": "自动内容示例 · 动作包",
        "packVersion": "1.0.0",
        "description": "自动内容发现与加载系统的示例动作包，包含一个日常关心动作。",
        "enabled": true,
        "actions": [
          {
            "id": "sample_offer_tea",
            "name": "递上一杯热茶",
            "category": "daily",
            "enabled": true,
            "description": "注意到对方有些疲惫，默默递上一杯热茶，不多说什么。",
            "intent": "用一个小动作表达关心",
            "interaction": "none",
            "requirements": {
              "minAffection": 0,
              "minTrust": 0
            },
            "considerations": {
              "relationship": 0.25,
              "context": 0.15,
              "personality": 0.15,
              "emotion": 0.15,
              "playerSignal": 0.2,
              "freshness": 0.1
            },
            "context": {
              "base": 0.55,
              "places": {
                "home": 0.8,
                "cafe": 0.7,
                "company": 0.6
              },
              "slots": {
                "morning": 0.5,
                "noon": 0.6,
                "evening": 0.75
              },
              "alone": 0.1,
              "crowd": -0.05
            },
            "personalityPref": {
              "warm": 0.6,
              "cautious": 0.4
            },
            "emotionFit": {
              "calm": 0.5,
              "tender": 0.5
            },
            "signalAffinity": {
              "vulnerability": 0.6,
              "comfortSeeking": 0.6
            },
            "signalAvoid": {
              "rejection": 0.6,
              "conflict": 0.5
            },
            "cooldownTurns": 2,
            "repeatPenalty": 0.2,
            "effects": {
              "onInitiate": [],
              "onAccepted": [],
              "onRejected": []
            }
          }
        ]
      }
    }
  ],
  "stories": [
    {
      "file": "stories/opening.json",
      "pack": {
        "schemaVersion": 1,
        "packType": "story",
        "packId": "sample.opening",
        "packName": "自动内容示例 · 傍晚开场",
        "packVersion": "1.0.0",
        "description": "自动内容发现与加载系统的示例剧情包：文本卡 → 输入姓名 → 选择分支 → 结束。不含媒体引用。",
        "entryNodeId": "open",
        "variables": {
          "met": false,
          "route": ""
        },
        "nodes": [
          {
            "id": "open",
            "type": "text",
            "title": "傍晚的开场",
            "textType": "narration",
            "body": "傍晚的光落在窗沿上。今天，会有人记住你的名字。",
            "confirmLabel": "继续",
            "nextNodeId": "ask_name"
          },
          {
            "id": "ask_name",
            "type": "input",
            "title": "你叫什么？",
            "description": "这个名字会保存到统一玩家资料。",
            "submitLabel": "确认姓名",
            "fields": [
              {
                "id": "player_name",
                "label": "名字",
                "placeholder": "输入你的名字",
                "required": true,
                "maxLength": 20,
                "trim": true,
                "writeTo": "player.name"
              }
            ],
            "nextNodeId": "greet"
          },
          {
            "id": "greet",
            "type": "text",
            "title": "登记完成",
            "textType": "hint",
            "body": "你的名字已经记下。接下来选择今天傍晚的去处。",
            "setVariables": {
              "met": true
            },
            "nextNodeId": "choose_route"
          },
          {
            "id": "choose_route",
            "type": "choice",
            "title": "傍晚的去处",
            "options": [
              {
                "id": "home",
                "title": "先回家",
                "description": "回到熟悉的房间，把今天放慢一点。",
                "setVariables": {
                  "route": "home"
                },
                "nextNodeId": "finish"
              },
              {
                "id": "walk",
                "title": "沿着街走一走",
                "description": "不急着回去，看看街边还没熄的灯。",
                "setVariables": {
                  "route": "walk"
                },
                "nextNodeId": "finish"
              }
            ]
          },
          {
            "id": "finish",
            "type": "end",
            "title": "示例结束 · 傍晚",
            "body": "剧情结束，点击下方按钮回到普通聊天。",
            "confirmLabel": "返回聊天"
          }
        ]
      }
    }
  ]
};
