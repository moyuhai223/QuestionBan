// ⚠ 本文件由 tools/build_banks.py 自动生成，请勿手动修改（下次部署会被覆盖）。
// 新增题库：把 database.<名>.js 放进仓库根目录即可，无需改任何配置；
// 文件内写好 const questionBankName = "..."; 可选 questionBankId / questionBankOrder。
const QB_BANKS = [
    { id: "aqsy882", file: "database.js", name: "安全生产月 · 882题", count: 882 },
    { id: "aqzs396", file: "database.aqzs396.js", name: "安全知识 · 396题", count: 396 },
    { id: "jingsai394", file: "database.jingsai394.js", name: "竞赛400校正 · 394题", count: 394 },
    { id: "danxuan150", file: "database.danxuan150.js", name: "单选速记 · 150题", count: 150 },
    { id: "smoketest", file: "database.smoketest.js", name: "冒烟测试 · 3题", count: 3 },
];

// 默认题库：文件名为 database.js 的那个，index.html 已用 <script> 直接载入
const QB_DEFAULT_BANK = "aqsy882";

// 题库内容指纹：内容变了才会变，用作 fetch 的缓存键，免去手动改版本号
const QB_BANK_VER = "2af2c96317";
