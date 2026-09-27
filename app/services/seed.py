"""数据初始化（种子数据）。

与 Node 参考实现 legacy-node/server/seed.js 逐项对齐：

  - 功能权限树 / 角色 / 部门树 / 演示账号
  - 8 份真实可解析的示例知识文档（Markdown / TXT / PDF / Word）
  - 覆盖四维数据权限（全局 / 部门 / 角色 / 个人）的典型配置
  - 回放历史问答日志，用于 FAQ 挖掘、知识缺口与运营看板演示

用法：
    python -m app.services.seed            # 仅在库为空时初始化
    python -m app.services.seed --reset    # 清库后重建
"""

import json
import os
import random
import sys
from datetime import timedelta

from .. import config
from ..core.permissions import DEFAULT_ROLES, flatten_permissions
from ..core.security import hash_password, now_iso, uid
from ..utils.jstime import iso, now
from ..utils.pdf import create_docx, create_pdf
from . import acl, agent, faq, ingest, metrics

# ==================================================================== 示例文档内容

DOC_TRAVEL = """# 差旅费用报销标准（2026 版）

## 一、适用范围
本标准适用于集团及各子公司全体正式员工的国内、国外公务出差费用报销。实习生、外包人员出差需由用人部门总监审批后参照执行。

## 二、出差审批流程
1. 员工出差前须在 OA 系统提交《出差申请单》，注明出差事由、目的地、起止日期与预算金额。
2. 国内出差由直属部门负责人审批，单次预算超过 8000 元须由分管副总审批。
3. 国外出差一律须经分管副总与总经理双签审批。
4. 未审批自行出差产生的费用，公司不予报销。

## 三、住宿费报销标准
住宿费按出差人员职级与城市类别执行限额标准，超出部分由个人承担。

| 城市类别 | 覆盖城市 | 总监及以上 | 经理级 | 普通员工 |
| --- | --- | --- | --- | --- |
| 一类城市 | 北京、上海、广州、深圳、杭州 | 900 元/晚 | 650 元/晚 | 500 元/晚 |
| 二类城市 | 省会城市、计划单列市 | 700 元/晚 | 500 元/晚 | 400 元/晚 |
| 三类城市 | 其他地级市及以下 | 500 元/晚 | 400 元/晚 | 300 元/晚 |

同性别同职级员工同行出差，应安排合住标准间，按一间房的标准报销。因公司统一安排会议住宿的，按会议通知标准实报实销，不受上表限制。

## 四、交通费报销标准
1. 飞机：总监及以上可乘坐经济舱全价，经理级及以下仅可乘坐经济舱折扣票（折扣不低于 6 折）；单程飞行时间超过 5 小时或夜间飞行超过 3 小时的，可乘坐公务舱。
2. 火车：4 小时以内行程原则上乘坐高铁二等座，4 小时以上可乘坐高铁一等座；总监及以上可乘坐商务座。
3. 市内交通：出差期间市内交通费按实际发生额报销，单日上限 150 元，需提供行程记录或发票。
4. 自驾：经审批自驾出差的，按实际里程每公里 1.2 元补贴过路费与油费，不再另行报销交通费。

## 五、出差补贴标准
出差补贴按自然日计算，出发当日与返回当日各按半天计发。

| 地区 | 补贴标准 |
| --- | --- |
| 国内一般地区 | 150 元/天 |
| 国内一类城市 | 220 元/天 |
| 港澳台地区 | 500 元/天 |
| 国外地区 | 80 美元/天 |

## 六、报销时限与凭证要求
1. 出差结束后 15 个工作日内须提交报销单据，逾期超过 30 天的须由部门负责人书面说明原因。
2. 住宿费必须提供增值税专用发票或电子发票，发票抬头须为「公司全称」，纳税人识别号须与公司一致。
3. 交通费需提供行程单、登机牌或车票原件；电子发票须在发票查验平台验真后提交。
4. 报销单须经部门负责人、财务复核岗、财务经理三级审批后方可付款，通常 5 个工作日内到账。

## 七、不予报销的情形
1. 与公务无关的观光、娱乐、健身、洗衣等个人消费。
2. 因个人原因产生的改签费、退票费、超重行李费。
3. 无有效发票或发票信息与实际不符的费用。
4. 未经审批的出差及超标部分的费用。
"""

DOC_SALARY_LINES = [
    "# 第一章 总则",
    "第一条 为建立健全公司高级管理人员（以下简称「高管」）激励约束机制，制定本细则。",
    "第二条 本细则适用于公司总监及以上职级人员、核心技术人员及经董事会认定的其他激励对象。",
    "第三条 高管薪酬由基本年薪、绩效年薪、专项奖励与股权激励四部分构成。",
    "# 第二章 薪酬结构",
    "第四条 基本年薪与绩效年薪的比例为 6:4。基本年薪按月平均发放，绩效年薪依据年度考核结果一次性核定。",
    "第五条 年度考核结果为 A 的，绩效年薪按 120% 发放；B 按 100%；C 按 70%；D 不予发放且下调次年基本年薪 10%。",
    "第六条 公司高管基本年薪区间为：总监级 60 万至 90 万元，副总裁级 120 万至 200 万元，总裁级 240 万至 360 万元。",
    "# 第三章 股权激励",
    "第七条 股权激励采用限制性股票与期权相结合的方式，授予对象须在公司连续服务满 2 年。",
    "第八条 限制性股票授予价格为授予日前 20 个交易日均价的 50%，锁定期 12 个月，分三期解锁，每期解锁比例分别为 40%、30%、30%。",
    "第九条 期权行权价格为授予日收盘价，行权期为授予日起满 12 个月后的 36 个月内。",
    "第十条 激励对象离职的，已授予但未解锁的限制性股票由公司按授予价格回购注销；已过行权期未行权的期权自动失效。",
    "# 第四章 保密与竞业限制",
    "第十一条 高管薪酬信息属于公司最高商业秘密，仅人力资源部薪酬绩效岗、公司经营班子成员可查阅。",
    "第十二条 任何员工不得相互打听、传播、泄露他人薪酬信息，违者按《员工奖惩管理办法》给予解除劳动合同处理。",
    "第十三条 高管离职后 2 年内不得从事与公司有竞争关系的业务，公司按离职前 12 个月平均工资的 50% 按月支付竞业限制补偿。",
    "# 第五章 附则",
    "第十四条 本细则由人力资源部负责解释与修订，自 2026 年 1 月 1 日起施行。",
    "第十五条 本细则经董事会审议通过后生效，此前相关规定与本细则不一致的，以本细则为准。",
]

DOC_LEAVE_LINES = [
    "# 员工年假与假期管理办法",
    "## 一、适用范围",
    "本办法适用于与公司签订劳动合同的全体正式员工，试用期员工转正后当年度年假按转正之日起折算。",
    "## 二、年假天数",
    "员工累计工作年限与对应年假天数如下：",
    "满 1 年不满 10 年：5 天；满 10 年不满 20 年：10 天；满 20 年及以上：15 天。",
    "入职当年年假天数 = (当年剩余日历天数 / 365) × 应享年假天数，不足 1 天的部分不予计算。",
    "## 三、年假使用规则",
    "年假以天为单位，最小休假单位为半天。年假应在当年度内使用完毕，因工作需要未使用的，经部门负责人与人力资源部批准可结转至次年第一季度，逾期作废。",
    "公司安排的统一放假（如春节长假）优先冲抵员工年假。",
    "## 四、其他假期",
    "病假：凭二级以上医院证明，病假期间工资按基本工资的 70% 计发。",
    "婚假：10 个自然日，需提供结婚证，须在领证后 1 年内使用。",
    "产假：158 天（含国家规定 98 天与地方奖励 60 天），难产增加 15 天，多胞胎每多一胎增加 15 天。",
    "陪产假：15 个自然日。",
    "丧假：直系亲属 3 个自然日，旁系亲属 1 个自然日。",
    "## 五、请假流程",
    "员工请假须提前在 OA 系统提交申请，1 天以内由直属主管审批，3 天以内由部门负责人审批，3 天以上须由分管副总审批并抄送人力资源部备案。",
]

DOC_FRESH = """# 生鲜食品退换货处理规范

## 一、适用范围
本规范适用于全渠道（APP、小程序、线下门店、第三方平台）销售的生鲜类商品，包括水果、蔬菜、肉禽蛋品、水产海鲜、乳制品及冷冻食品。

## 二、理赔时效
生鲜商品签收后请在 48 小时内完成验收并申请售后。超过 48 小时提出的破损、变质类申请，需提供开箱视频方可受理。

## 三、生鲜食品破损如何申请退款（标准流程）
1. 签收后立即开箱验收，发现破损、腐烂、漏液、化冻等问题时，先拍照或录制开箱视频留存证据。
2. 进入 APP「我的订单」，找到对应订单，点击「申请售后」，售后类型选择「生鲜破损/品质问题」。
3. 上传至少 3 张清晰照片：商品整体照、破损部位特写照、外包装与运单号合照。
4. 填写问题描述与诉求（仅退款 / 退款退货 / 补发），提交申请。
5. 客服将在 2 小时内完成审核，审核通过后原路退回款项，一般 1 至 3 个工作日到账，生鲜品类不要求寄回商品。

## 四、破损赔付比例
| 破损程度 | 判定标准 | 赔付方案 |
| --- | --- | --- |
| 轻微破损 | 破损占比 10% 以内 | 按破损部分金额退款 |
| 中度破损 | 破损占比 10% 至 50% | 按订单金额 50% 退款 |
| 严重破损 | 破损占比 50% 以上 | 全额退款 |
| 整单变质 | 全部商品不可食用 | 全额退款并补偿 20 元无门槛券 |

## 五、特殊情形处理
1. 未按要求冷链储存导致的变质，不予赔付，但可协助联系供应商协商。
2. 同一用户 30 天内申请生鲜破损售后超过 5 次的，将触发风控复核，需客服主管人工审核。
3. 因快递暴力分拣导致的破损，责任归属承运方，平台先行赔付后向承运方追偿，用户无需介入。

## 六、客服话术要求
客服受理生鲜破损售后时，应先安抚用户情绪，致歉并说明处理时效，不得要求用户自行承担运费，不得以「已签收」为由拒绝受理。
"""

DOC_COMPLAINT = """# 客户投诉升级与赔付标准

## 一、投诉分级
| 等级 | 定义 | 首次响应时限 | 处理时限 |
| --- | --- | --- | --- |
| 一级（重大） | 涉及人身安全、媒体曝光、群体投诉、监管介入 | 15 分钟 | 4 小时 |
| 二级（严重） | 涉及较大金额争议、多次未解决、用户明确表示投诉平台 | 30 分钟 | 8 小时 |
| 三级（一般） | 商品质量、物流延迟、服务态度等一般性不满 | 2 小时 | 24 小时 |
| 四级（咨询） | 咨询类、建议类 | 4 小时 | 48 小时 |

## 二、升级路径
前台客服 -> 客服组长 -> 客服主管 -> 客服中心负责人 -> 分管副总。一级投诉必须同步抄送公关部与法务部。

## 三、赔付授权
1. 客服专员单笔赔付上限 50 元，可自主决定。
2. 客服组长单笔上限 200 元。
3. 客服主管单笔上限 1000 元。
4. 超过 1000 元的赔付须由客服中心负责人审批，超过 5000 元须由分管副总审批。

## 四、工单归档
所有投诉工单须在系统内完整记录处理过程、通话录音、赔付凭证，保存期不少于 3 年。月度投诉分析报告于次月 5 日前提交客服中心负责人。
"""

DOC_SALES_CONFIDENTIAL = """# 销售部客户信息保密规定

## 一、保密范围
1. 客户名单、联系人信息、决策链关系图谱。
2. 历史成交价格、折扣政策、返点协议、账期约定。
3. 招投标文件、报价方案、竞争对手分析报告。
4. 客户系统账号、接口密钥等技术凭据。

## 二、使用权限
客户信息实行「谁开发、谁负责、分级共享」原则：
- 客户归属销售可查看并维护名下客户的完整信息。
- 同区域销售主管可查看本区域内客户的成交价格与返点政策。
- 跨区域、跨部门查阅客户信息，须提交《客户信息查阅申请单》，由销售部负责人与法务部双签批准。
- 技术支持、售后服务人员仅可查看履约所必需的客户联系信息，不得查看价格与返点数据。

## 三、禁止行为
1. 禁止将客户信息导出至个人邮箱、个人网盘、个人手机。
2. 禁止在微信群、钉钉群等社交工具中传输客户名单与价格表。
3. 禁止离职后带走、使用或向第三方披露公司客户信息。
4. 禁止利用客户信息从事与公司利益冲突的业务。

## 四、离职交接
销售人员在办理离职手续时须完成客户资料全量移交并签署《保密与竞业承诺书》，未完成移交的不予办理离职证明与提成结算。

## 五、违规处理
违反本规定造成公司损失的，公司有权追偿全部损失并解除劳动合同；构成侵犯商业秘密罪的，移送司法机关处理。
"""

DOC_REBATE_LINES = [
    "# 区域销售返点核算细则（华北区专用）",
    "## 一、适用对象",
    "本细则适用于华北销售大区（含北京、天津、河北、山西、内蒙古）全体销售人员的返点核算。",
    "## 二、返点阶梯",
    "季度回款额低于 300 万元的，返点比例 1.5%；300 万元至 600 万元部分，返点比例 2.5%；600 万元至 1000 万元部分，返点比例 3.5%；超过 1000 万元部分，返点比例 5%。",
    "返点按季度累计阶梯递进计算，不适用超额累进之外的重复计算。",
    "## 三、扣减规则",
    "1. 季度内发生退货退款的，回款额按扣除退货金额后的净额计算。",
    "2. 应收账款逾期超过 90 天的订单，不计入当季回款额，待款项到账后计入到账季度。",
    "3. 因销售原因导致客户投诉升级为一级投诉的，当季返点扣减 20%。",
    "## 四、发放时间",
    "季度返点于次季度首月 20 日前随工资发放，个税由公司代扣代缴。",
]

DOC_SECURITY = """# 信息安全与数据分级管理规范

## 一、数据分级
公司数据按敏感程度分为四级：
| 级别 | 名称 | 典型数据 | 访问范围 |
| --- | --- | --- | --- |
| L1 | 公开数据 | 官网内容、公开产品介绍、招聘信息 | 全员及外部 |
| L2 | 内部数据 | 内部流程、培训材料、常规制度 | 全体员工 |
| L3 | 敏感数据 | 客户信息、合同条款、成本数据、财务明细 | 授权部门与岗位 |
| L4 | 核心机密 | 高管薪酬、并购信息、核心算法、源代码 | 指定人员，需审批授权 |

## 二、访问控制原则
1. 最小权限原则：仅授予完成工作所必需的最小数据访问范围。
2. 职责分离原则：数据的申请、审批、使用、审计由不同角色承担。
3. 默认拒绝原则：未明确授权的数据一律视为不可访问。
4. 全程留痕原则：所有敏感数据访问行为须记录日志并保留 6 个月以上。

## 三、账号与口令
1. 系统账号实行实名制，禁止共享账号、代他人登录。
2. 口令长度不少于 12 位，须包含大小写字母、数字与符号，90 天强制更换。
3. 重要系统须开启双因素认证（短信验证码或动态令牌）。

## 四、终端与外发
1. 办公电脑须安装公司统一的终端安全软件并开启全盘加密。
2. 禁止使用个人设备存储 L3、L4 级数据。
3. 向外发送 L3 级以上数据须经数据所有者审批并采用加密方式传输。

## 五、违规责任
违反本规范导致数据泄露的，视情节给予警告、降职、解除劳动合同等处理；造成重大损失的依法追究法律责任。
"""

DOC_BONDED_LINES = [
    "# 海外直邮保税仓清关延误处理说明",
    "## 一、延误常见原因",
    "1. 海关查验：抽检比例约 3% 至 5%，查验耗时通常 1 至 3 个工作日。",
    "2. 申报信息不符：收件人身份证信息与订单信息不一致，需重新申报，耗时 2 个工作日。",
    "3. 保税仓爆仓：大促期间入库排队，出库时效由 24 小时延长至 72 小时。",
    "4. 节假日与恶劣天气：口岸闭关或航班取消导致整体链路顺延。",
    "## 二、用户侧处理方案",
    "清关延误超过 7 个自然日的订单，用户可申请以下方案之一：",
    "方案一：继续等待，平台补偿 30 元无门槛优惠券。",
    "方案二：申请退款，全额原路退回，3 至 5 个工作日到账。",
    "方案三：更换为国内现货同款商品发货，差价多退少补。",
    "## 三、客服操作要求",
    "客服须在用户咨询后 30 分钟内查询海关申报状态并回复预计到达时间，不得使用「不清楚」「再等等」等模糊表述。",
    "对于延误超过 15 天的订单，客服应主动发起关怀外呼并提供额外补偿方案。",
]

BATCH_FILES = [
    {
        "name": "产品线介绍.md",
        "content": """# 主营业务产品线介绍

## 一、生鲜电商平台
面向 C 端用户的生鲜食品电商平台，SKU 超过 8000 个，覆盖水果蔬菜、肉禽蛋品、水产海鲜、乳品烘焙四大类目，支持次日达与定时达。

## 二、企业采购系统
面向企事业单位的一站式采购平台，提供食材配送、福利采购、办公物资三类服务，支持对公结算、月结账期与专属客户经理。

## 三、供应链 SaaS
为中小生鲜商家提供订单管理、库存管理、冷链温控监测与智能补货建议的 SaaS 工具，按年订阅收费。""",
    },
    {
        "name": "客服标准话术.md",
        "content": """# 客服标准话术手册

## 一、开场
「您好，很高兴为您服务，请问有什么可以帮您？」

## 二、致歉
「非常抱歉给您带来了不好的体验，我马上为您处理。」

## 三、等待
「请您稍等，我这边为您查询一下，预计需要 1 分钟。」

## 四、结束
「请问还有其他可以帮您的吗？如后续有任何问题，欢迎随时联系我们，祝您生活愉快。」

## 五、禁忌用语
禁止使用「这是规定」「不是我负责的」「你听懂了吗」「没办法」等表述。""",
    },
    {
        "name": "常见问题汇总.md",
        "content": """# 常见问题汇总（FAQ 底稿）

1. 配送费如何计算？满 99 元免配送费，未满按 6 元收取。
2. 支持哪些支付方式？支持微信支付、支付宝、银联、对公转账。
3. 发票如何开具？订单完成后在「我的-发票管理」申请电子发票，24 小时内开具。
4. 会员权益有哪些？会员享 98 折、免配送费、专属客服通道。
5. 如何修改收货地址？未出库可在订单详情页修改，已出库请联系客服。""",
    },
]

# ==================================================================== 组织与账号

DEPARTMENTS = [
    {
        "key": "hq",
        "name": "集团总部",
        "parent": None,
        "leader": "王总",
        "remark": "集团决策与管理中枢",
    },
    {
        "key": "finance",
        "name": "财务部",
        "parent": "hq",
        "leader": "赵敏",
        "remark": "账务、资金、税务与费用报销",
    },
    {
        "key": "hr",
        "name": "人力资源部",
        "parent": "hq",
        "leader": "李慧",
        "remark": "组织、薪酬、绩效与员工关系",
    },
    {
        "key": "sales",
        "name": "销售部",
        "parent": "hq",
        "leader": "周强",
        "remark": "全渠道销售与客户拓展",
    },
    {
        "key": "sales_north",
        "name": "华北销售大区",
        "parent": "sales",
        "leader": "张三",
        "remark": "北京、天津、河北、山西、内蒙古",
    },
    {
        "key": "service",
        "name": "客户服务中心",
        "parent": "hq",
        "leader": "李四",
        "remark": "售前咨询、售后处理与投诉管理",
    },
    {
        "key": "rd",
        "name": "技术研发部",
        "parent": "hq",
        "leader": "陈默",
        "remark": "平台研发与运维",
    },
]

USERS = [
    {
        "username": "admin",
        "password": "admin123",
        "displayName": "陈默",
        "dept": "rd",
        "title": "系统管理员",
        "roles": ["super_admin"],
    },
    {
        "username": "zhishiku",
        "password": "kh123456",
        "displayName": "林知源",
        "dept": "rd",
        "title": "知识运营专员",
        "roles": ["knowledge_admin"],
    },
    {
        "username": "zhangsan",
        "password": "user123",
        "displayName": "张三",
        "dept": "sales_north",
        "title": "华北区销售主管",
        "roles": ["normal_user"],
    },
    {
        "username": "lisi",
        "password": "user123",
        "displayName": "李四",
        "dept": "service",
        "title": "客服中心主管",
        "roles": ["normal_user"],
    },
    {
        "username": "lihr",
        "password": "user123",
        "displayName": "李慧",
        "dept": "hr",
        "title": "薪酬绩效经理",
        "roles": ["normal_user"],
    },
    {
        "username": "wangzong",
        "password": "user123",
        "displayName": "王振宇",
        "dept": "hq",
        "title": "集团副总裁",
        "roles": ["management"],
    },
    {
        "username": "zhaomin",
        "password": "user123",
        "displayName": "赵敏",
        "dept": "finance",
        "title": "财务经理",
        "roles": ["normal_user"],
    },
]

# ==================================================================== 执行：权限 / 角色 / 部门 / 账号


def seed_permissions():
    flat = flatten_permissions()
    for p in flat:
        db_run(
            "INSERT INTO permissions(code,name,type,parent,sort) VALUES(?,?,?,?,?) "
            "ON CONFLICT(code) DO UPDATE SET name=excluded.name, type=excluded.type, "
            "parent=excluded.parent, sort=excluded.sort",
            p["code"],
            p["name"],
            p["type"],
            p["parent"],
            p["sort"],
        )
    return len(flat)


def seed_roles():
    from .. import db

    role_ids = {}
    for r in DEFAULT_ROLES:
        row = db.get("SELECT * FROM roles WHERE code=?", r["code"])
        if not row:
            rid = uid("role")
            db.run(
                "INSERT INTO roles(id,code,name,description,is_system,created_at) VALUES(?,?,?,?,?,?)",
                rid,
                r["code"],
                r["name"],
                r["description"],
                r["isSystem"],
                now_iso(),
            )
            row = db.get("SELECT * FROM roles WHERE id=?", rid)
        db.run("DELETE FROM role_permissions WHERE role_id=?", row["id"])
        for p in r["perms"]:
            db.run(
                "INSERT OR IGNORE INTO role_permissions(role_id,perm_code) VALUES(?,?)",
                row["id"],
                p,
            )
        role_ids[r["code"]] = row["id"]
    return role_ids


def seed_departments():
    from .. import db

    ids = {}
    for d in DEPARTMENTS:
        did = uid("dept")
        parent = ids.get(d["parent"]) if d["parent"] else None
        parent_row = (
            db.get("SELECT * FROM departments WHERE id=?", parent) if parent else None
        )
        path = f"{parent_row['path']}/{parent_row['id']}" if parent_row else ""
        level = (parent_row["level"] + 1) if parent_row else 1
        db.run(
            "INSERT INTO departments(id,name,parent_id,path,level,sort,leader,remark,created_at) "
            "VALUES(?,?,?,?,?,?,?,?,?)",
            did,
            d["name"],
            parent,
            path,
            level,
            len(ids),
            d["leader"],
            d["remark"],
            now_iso(),
        )
        ids[d["key"]] = did
    return ids


def seed_users(dept_ids, role_ids):
    from .. import db

    ids = {}
    for u in USERS:
        uuid = uid("user")
        cred = hash_password(u["password"])
        db.run(
            "INSERT INTO users(id,username,password_salt,password_hash,display_name,department_id,"
            "title,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            uuid,
            u["username"],
            cred["salt"],
            cred["hash"],
            u["displayName"],
            dept_ids.get(u["dept"]),
            u["title"],
            "active",
            now_iso(),
        )
        for rc in u["roles"]:
            if role_ids.get(rc):
                db.run(
                    "INSERT OR IGNORE INTO user_roles(user_id,role_id) VALUES(?,?)",
                    uuid,
                    role_ids[rc],
                )
        ids[u["username"]] = uuid
    return ids


def db_run(sql, *params):
    from .. import db

    return db.run(sql, *params)


# ---------------------------------------------------------------- 文档数据集
def write_dataset_files():
    directory = config.SAMPLE_DIR
    directory.mkdir(parents=True, exist_ok=True)
    files = {}

    def write(name, buf):
        p = directory / name
        if isinstance(buf, str):
            p.write_text(buf, encoding="utf-8", newline="")
        else:
            p.write_bytes(buf)
        files[name] = str(p)
        return str(p)

    write("差旅费用报销标准.md", DOC_TRAVEL)
    write(
        "员工年假与假期管理办法.docx",
        create_docx(title="员工年假与假期管理办法", lines=DOC_LEAVE_LINES),
    )
    write(
        "高管薪酬与股权激励细则.pdf",
        create_pdf(title="高管薪酬与股权激励细则", lines=DOC_SALARY_LINES),
    )
    write("生鲜食品退换货处理规范.md", DOC_FRESH)
    write("客户投诉升级与赔付标准.txt", DOC_COMPLAINT)
    write("销售部客户信息保密规定.md", DOC_SALES_CONFIDENTIAL)
    write(
        "区域销售返点核算细则.docx",
        create_docx(title="区域销售返点核算细则（华北区专用）", lines=DOC_REBATE_LINES),
    )
    write("信息安全与数据分级管理规范.md", DOC_SECURITY)
    write("海外直邮保税仓清关延误处理说明.md", "\n".join(DOC_BONDED_LINES))

    # 批量导入演示目录
    batch_dir = directory / "批量导入示例"
    batch_dir.mkdir(parents=True, exist_ok=True)
    for f in BATCH_FILES:
        (batch_dir / f["name"]).write_text(f["content"], encoding="utf-8", newline="")

    return files


# 知识单元定义（含四维权限配置）
# acl: {'global': True, 'dept': [key], 'role': [code], 'user': [username]}
DOCUMENTS = [
    {
        "file": "差旅费用报销标准.md",
        "title": "差旅费用报销标准（2026 版）",
        "category": "财务报销",
        "ext": ".md",
        "acl": {"global": True},
        "desc": "全员公开的差旅审批、住宿、交通、补贴与报销时限标准",
    },
    {
        "file": "高管薪酬与股权激励细则.pdf",
        "title": "高管薪酬与股权激励细则",
        "category": "人力资源",
        "ext": ".pdf",
        "acl": {"dept": ["hr"], "role": ["management"]},
        "desc": "L4 核心机密：仅人力资源部与公司管理层角色可查阅",
    },
    {
        "file": "员工年假与假期管理办法.docx",
        "title": "员工年假与假期管理办法",
        "category": "人力资源",
        "ext": ".docx",
        "acl": {"global": True},
        "desc": "全员公开的年假天数、折算规则与各类假期规定",
    },
    {
        "file": "生鲜食品退换货处理规范.md",
        "title": "生鲜食品退换货处理规范",
        "category": "客服售后",
        "ext": ".md",
        "acl": {"global": True},
        "desc": "全员公开的生鲜破损退款流程与赔付比例标准",
    },
    {
        "file": "客户投诉升级与赔付标准.txt",
        "title": "客户投诉升级与赔付标准",
        "category": "客服售后",
        "ext": ".txt",
        "acl": {"dept": ["service"]},
        "desc": "客户服务中心部门共享：投诉分级、升级路径与赔付授权",
    },
    {
        "file": "销售部客户信息保密规定.md",
        "title": "销售部客户信息保密规定",
        "category": "合规安全",
        "ext": ".md",
        "acl": {"dept": ["sales"]},
        "desc": "销售部部门共享（含华北销售大区下级继承）",
    },
    {
        "file": "区域销售返点核算细则.docx",
        "title": "区域销售返点核算细则（华北区专用）",
        "category": "销售管理",
        "ext": ".docx",
        "acl": {"user": ["zhangsan"]},
        "desc": "个人专属权限示例：仅张三可查阅",
    },
    {
        "file": "信息安全与数据分级管理规范.md",
        "title": "信息安全与数据分级管理规范",
        "category": "合规安全",
        "ext": ".md",
        "acl": {"global": True},
        "desc": "全员公开的数据分级、访问控制与外发规范",
    },
]


def apply_acl(document_id, acl_cfg, dept_ids, role_ids, user_ids, actor):
    subjects = []
    if acl_cfg.get("global"):
        subjects.append({"type": "global", "id": "_all_"})
    for k in acl_cfg.get("dept") or []:
        if dept_ids.get(k):
            subjects.append({"type": "department", "id": dept_ids[k]})
    for c in acl_cfg.get("role") or []:
        if role_ids.get(c):
            subjects.append({"type": "role", "id": role_ids[c]})
    for u in acl_cfg.get("user") or []:
        if user_ids.get(u):
            subjects.append({"type": "user", "id": user_ids[u]})
    if subjects:
        acl.set_acl(document_id, subjects, actor)


# ---------------------------------------------------------------- 历史问答回放
HISTORY_PLAN = [
    # ≡≡ 场景一：跨部门财务与薪酬制度问答隔离
    {"user": "zhangsan", "q": "出差住宿费报销标准是多少？", "times": 3},
    {"user": "zhangsan", "q": "一类城市的住宿费限额是多少钱一晚？", "times": 2},
    {"user": "zhaomin", "q": "出差补贴一天多少钱？", "times": 2},
    {
        "user": "zhangsan",
        "q": "高管薪酬与股权激励是如何规定的？",
        "times": 3,
    },  # 触发权限拦截
    {
        "user": "zhangsan",
        "q": "股权激励的授予价格怎么确定？",
        "times": 2,
    },  # 触发权限拦截
    {
        "user": "lihr",
        "q": "高管绩效年薪与考核结果如何挂钩？",
        "times": 2,
    },  # 人力资源部可访问
    {
        "user": "wangzong",
        "q": "限制性股票的解锁比例是怎样的？",
        "times": 2,
    },  # 管理层角色可访问
    # ≡≡ 场景二：客服高频退换货问答沉淀
    {"user": "lisi", "q": "生鲜食品破损如何申请退款", "times": 9},
    {"user": "lisi", "q": "生鲜食品破损怎么申请退款？", "times": 8},
    {"user": "lisi", "q": "收到生鲜食品破损了怎么退款", "times": 7},
    {"user": "lisi", "q": "生鲜食品破损退款流程是什么", "times": 7},
    {"user": "lisi", "q": "生鲜食品破损可以申请退款吗", "times": 6},
    {"user": "lisi", "q": "生鲜到货破损如何申请退款", "times": 6},
    {"user": "zhangsan", "q": "生鲜食品破损要怎么申请退款", "times": 5},
    {"user": "zhangsan", "q": "生鲜食品破损能全额退款吗", "times": 4},
    {"user": "lisi", "q": "生鲜破损赔付比例是多少？", "times": 3},
    {"user": "lisi", "q": "生鲜食品破损申请退款需要寄回商品吗？", "times": 2},
    # ≡≡ 知识缺口：库中暂无对应文档
    {"user": "lisi", "q": "海外直邮保税仓清关延误怎么办", "times": 4},
    {"user": "lisi", "q": "海外直邮保税仓清关延误如何处理", "times": 3},
    {"user": "lisi", "q": "保税仓清关延误超过七天有什么补偿", "times": 2},
    {"user": "zhangsan", "q": "海外直邮报关需要提供哪些资料", "times": 2},
    # ≡≡ 其他常规提问，充实看板数据
    {"user": "zhangsan", "q": "年假天数是怎么计算的？", "times": 3},
    {"user": "zhangsan", "q": "入职不满一年有年假吗？", "times": 2},
    {"user": "zhaomin", "q": "病假期间工资如何计发？", "times": 2},
    {"user": "lihr", "q": "婚假有多少天？", "times": 1},
    {"user": "lisi", "q": "客户投诉分为几个等级？", "times": 3},
    {"user": "lisi", "q": "一级投诉的响应时限是多久？", "times": 2},
    {"user": "lisi", "q": "客服主管的赔付授权额度是多少？", "times": 2},
    {"user": "zhangsan", "q": "客户信息可以导出到个人邮箱吗？", "times": 2},
    {"user": "zhangsan", "q": "华北区销售返点比例是多少？", "times": 3},
    {"user": "zhangsan", "q": "返点什么时候发放？", "times": 2},
    {"user": "admin", "q": "数据分级的 L4 级包括哪些内容？", "times": 2},
    {"user": "zhaomin", "q": "公司数据分为几个保密级别？", "times": 2},
    {"user": "zhaomin", "q": "报销单需要几级审批？", "times": 2},
    {"user": "zhaomin", "q": "发票抬头有什么要求？", "times": 2},
    {"user": "admin", "q": "口令长度要求是多少位？", "times": 1},
    {"user": "lihr", "q": "产假有多少天？", "times": 1},
]

DAYS = 7


def replay_history(user_ids):
    from .. import db

    flat = []
    for item in HISTORY_PLAN:
        for _ in range(item["times"]):
            flat.append({"user": item["user"], "q": item["q"]})
    # 打散顺序，模拟真实提问时间分布
    random.shuffle(flat)

    total = len(flat)
    days = DAYS
    done = 0
    conv_ids = []

    for i, item in enumerate(flat):
        uid_user = user_ids.get(item["user"])
        if not uid_user:
            continue
        user = db.get("SELECT * FROM users WHERE id=?", uid_user)
        ctx = acl.build_user_context(user)
        # 时间戳：按序号均匀分布在过去 days 天内
        offset_ms = int((i / total) * days * 86400_000) + int(
            random.random() * 3600_000
        )
        at = iso(now() - timedelta(milliseconds=(days * 86400_000 - offset_ms)))

        try:
            # 回放不需要 SSE 外发，emit 省略即可（agent.run_turn 默认 no-op）；
            # 原先收集的 events 列表只写不读，属于死代码
            r = agent.run_turn(
                user=user,
                ctx=ctx,
                question=item["q"],
                conversation_id=None,
                at=at,
            )
            if r and r.get("conversationId"):
                conv_ids.append({"convId": r["conversationId"], "userId": user["id"]})
        except Exception as e:
            print("[seed-history] 回放失败:", item["q"], e)
        done += 1
        if done % 20 == 0:
            print(f"   历史问答回放进度 {done}/{total}")

    # 模拟页面访问埋点（PV / UV）
    paths = ["/chat", "/knowledge", "/dashboard", "/sedimentation", "/org"]
    for d in range(days - 1, -1, -1):
        day_start = now() - timedelta(days=d)
        visits = 18 + int(random.random() * 26)
        for _ in range(visits):
            uname = USERS[int(random.random() * len(USERS))]["username"]
            at = iso(day_start - timedelta(hours=int(random.random() * 20)))
            metrics.record_view(
                user_ids.get(uname), paths[int(random.random() * len(paths))], at
            )

    # 会话侧边栏整理：每个用户仅保留最近 4 个会话，其余清理
    keep = {}
    for c in db.all_rows(
        "SELECT id, user_id FROM conversations ORDER BY created_at DESC"
    ):
        n = keep.get(c["user_id"], 0)
        if n < 4:
            keep[c["user_id"]] = n + 1
        else:
            db.run("DELETE FROM messages WHERE conversation_id=?", c["id"])
            db.run("DELETE FROM conversations WHERE id=?", c["id"])

    return {"replayed": done}


# ---------------------------------------------------------------- 主入口
def ensure_seed(silent=True, force=False):
    from .. import db

    user_count = int((db.get("SELECT COUNT(*) AS c FROM users") or {"c": 0})["c"] or 0)
    if user_count > 0 and not force:
        if not silent:
            print("   [seed] 检测到已有数据，跳过初始化")
        return {"skipped": True, "userCount": user_count}

    def log(m):
        if not silent:
            print(f"   [seed] {m}")

    os.environ["KH_INSTANT_STREAM"] = "1"

    log("写入功能权限树…")
    seed_permissions()
    log("写入角色与默认授权…")
    role_ids = seed_roles()
    log("构建部门树…")
    dept_ids = seed_departments()
    log("创建演示账号…")
    user_ids = seed_users(dept_ids, role_ids)

    log("生成示例知识文档（含 PDF / Word 二进制）…")
    files = write_dataset_files()

    log("导入知识单元并向量化…")
    admin = db.get("SELECT * FROM users WHERE username='admin'")
    imported = []
    for d in DOCUMENTS:
        p = files.get(d["file"])
        if not p:
            continue
        r = ingest.ingest_file(
            {
                "filePath": p,
                "originalName": d["file"],
                "title": d["title"],
                "category": d["category"],
                "source": "builtin",
                "ownerId": admin["id"],
                "description": d["desc"],
                "actor": admin,
            }
        )
        if not r.get("ok"):
            print(f"   [seed] 导入失败 {d['file']}: {r.get('error')}")
            continue
        apply_acl(r["document"]["id"], d["acl"], dept_ids, role_ids, user_ids, admin)
        imported.append({"title": d["title"], "chunks": r["chunks"], "acl": d["acl"]})
        log(f"  ✓ {d['title']}（{r['chunks']} 个切片）")

    log("回放历史问答日志（用于 FAQ 挖掘 / 知识缺口 / 看板）…")
    rep = replay_history(user_ids)

    log("执行首轮 FAQ 挖掘…")
    mine_report = faq.mine(window_days=7, min_freq=5)
    log(
        f"  挖掘完成：扫描 {mine_report['scanned']} 条日志，形成 {mine_report['clusters']} 个问题簇，"
        f"生成 {mine_report['created']} 个候选 FAQ"
    )

    faq.refresh_cache()
    acl.write_audit(
        admin,
        "config",
        "seed",
        "bootstrap",
        {
            "documents": len(imported),
            "chunks": sum(x["chunks"] for x in imported),
            "users": len(user_ids),
            "departments": len(dept_ids),
            "historyReplayed": rep["replayed"],
            "faqCandidates": mine_report["created"],
        },
    )

    os.environ.pop("KH_INSTANT_STREAM", None)

    summary = {
        "skipped": False,
        "permissions": len(flatten_permissions()),
        "roles": len(role_ids),
        "departments": len(dept_ids),
        "users": len(user_ids),
        "documents": len(imported),
        "chunks": sum(x["chunks"] for x in imported),
        "historyReplayed": rep["replayed"],
        "faqCandidates": mine_report["created"],
        "gaps": int((db.get("SELECT COUNT(*) AS c FROM gaps") or {"c": 0})["c"] or 0),
    }
    if not silent:
        print(f"   [seed] 初始化完成：{json.dumps(summary, ensure_ascii=False)}")
    return summary


def reset():
    from .. import db

    db.close_all()
    for f in (config.DB_FILE, f"{config.DB_FILE}-wal", f"{config.DB_FILE}-shm"):
        try:
            if f.exists():
                f.unlink()
        except Exception:
            pass
    print("   [seed] 数据库已重置")
    return ensure_seed(silent=False, force=True)


def _cli():
    from .. import db

    do_reset = "--reset" in sys.argv
    if do_reset:
        reset()
    else:
        ensure_seed(silent=False, force=True)
    print()
    print("   知识单元：", db.get("SELECT COUNT(*) AS c FROM documents")["c"])
    print("   切  片  ：", db.get("SELECT COUNT(*) AS c FROM chunks")["c"])
    print("   问答日志：", db.get("SELECT COUNT(*) AS c FROM qa_logs")["c"])
    print(
        "   候选FAQ ：",
        db.get("SELECT COUNT(*) AS c FROM faq_candidates WHERE status='pending'")["c"],
    )
    print("   知识缺口：", db.get("SELECT COUNT(*) AS c FROM gaps")["c"])
    print("   权限实体：", db.get("SELECT COUNT(*) AS c FROM doc_acl")["c"])
    print()


if __name__ == "__main__":
    try:
        _cli()
    except Exception:
        import traceback

        traceback.print_exc()
        sys.exit(1)
