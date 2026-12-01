// 临时冒烟测试题库：用于验证「丢文件 → CI 自动重建注册表 → 线上出现」这条链路。
// 验证完成后会被删除，不会长期留在仓库里。
const questionBankName = "冒烟测试 · 3题";
const questionBankOrder = 99;
const questionBank = [
  { "id": 1, "type": "单选题", "question": "冒烟测试题一：本题库用于验证自动注册（）。", "options": ["A. 甲", "B. 乙", "C. 丙"], "answer": "B" },
  { "id": 2, "type": "多选题", "question": "冒烟测试题二：以下哪些是自动注册的表现（）。", "options": ["A. 下拉框出现", "B. 无需改 js", "C. 需要手改配置"], "answer": "AB" },
  { "id": 3, "type": "判断题", "question": "冒烟测试题三：新增题库需要手动修改 banks.js。", "options": [], "answer": "×" }
];
