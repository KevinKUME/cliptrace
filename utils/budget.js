const DAILY_BUDGET = parseInt(process.env.AI_DAILY_BUDGET || '300', 10);

let dayKey = new Date().toISOString().slice(0, 10);
let spent = 0;

function rollover() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dayKey) {
    dayKey = today;
    spent = 0;
  }
}

function canSpend(count = 1) {
  rollover();
  return spent + count <= DAILY_BUDGET;
}

function spend(count = 1) {
  rollover();
  if (spent + count > DAILY_BUDGET) {
    const err = new Error('Daily AI budget reached');
    err.code = 'AI_BUDGET';
    throw err;
  }
  spent += count;
}

function remaining() {
  rollover();
  return Math.max(0, DAILY_BUDGET - spent);
}

module.exports = { canSpend, spend, remaining, DAILY_BUDGET };
