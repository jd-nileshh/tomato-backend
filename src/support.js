import { fail } from './errors.js';

const mins = (from, to = Date.now()) => Math.max(0, Math.round((to - from) / 60000));

// Deterministic, so ops labels are reproducible and never guessed by a model.
export function classifyDelay(o, prepMinutes = 15, now = Date.now()) {
  const end = +(o.delivered_at ?? now);
  const stages = [
    ['AWAITING_PAYMENT', 'payment had not succeeded', 5, o.payment_status === 'PENDING' && o.status === 'PLACED' && [o.created_at, now]],
    ['RESTAURANT_SLOW_TO_ACCEPT', 'the restaurant had not accepted the order', 5,
      o.payment_status !== 'PENDING' && [o.created_at, o.accepted_at ?? now]],
    ['KITCHEN_SLOW', 'the kitchen took longer than usual', prepMinutes, o.accepted_at && [o.accepted_at, o.ready_at ?? now]],
    ['NO_RIDER_AVAILABLE', 'no rider had taken the order', 3, o.ready_at && [o.ready_at, o.assigned_at ?? now]],
    ['RIDER_SLOW_TO_PICKUP', 'the rider took long to collect the food', 10, o.assigned_at && [o.assigned_at, o.picked_up_at ?? now]],
    ['SLOW_DELIVERY', 'the trip to you is taking long', 30, o.picked_up_at && [o.picked_up_at, end]],
  ];
  if (o.status === 'CANCELLED') return { code: 'CANCELLED', late: false, detail: 'the order was cancelled' };
  const over = stages.filter(([, , limit, span]) => span && mins(span[0], span[1]) > limit)
    .map(([code, detail, limit, span]) => ({ code, detail, minutes: mins(span[0], span[1]), over_by: mins(span[0], span[1]) - limit }))
    .sort((a, b) => b.over_by - a.over_by);
  return over.length ? { late: true, ...over[0] } : { code: 'ON_TIME', late: false, detail: 'every step so far is within its usual time' };
}

const TEXT = {
  PLACED: 'has been placed and is waiting for the restaurant to accept it',
  ACCEPTED: 'has been accepted and is being prepared',
  READY: 'is ready at the restaurant',
  PICKED_UP: 'has been picked up and is on the way',
  DELIVERED: 'has been delivered',
  CANCELLED: 'was cancelled',
};
// Reject model wording that claims a stage the order has not reached.
export const contradicts = (text, status) => [
  [/\bdelivered\b/i, ['DELIVERED']],
  [/picked[ -]up|on (its|the) way|out for delivery/i, ['PICKED_UP', 'DELIVERED']],
  [/cancell?ed/i, ['CANCELLED']],
  [/\bis ready\b|\bbeen prepared\b/i, ['READY', 'PICKED_UP', 'DELIVERED']],
  [/being (prepared|cooked)|preparing/i, ['ACCEPTED']],
].some(([re, ok]) => re.test(text) && !ok.includes(status));

const TOOLS = [
  { name: 'list_my_orders', description: "The signed-in customer's 5 latest orders.", input_schema: { type: 'object', properties: {} } },
  { name: 'get_order', description: 'Live status, timestamps, ETA and delay reason for one order.',
    input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
];

export function createSupport({ db, orders, eta, cfg, log = console }) {
  // Tools are scoped to the caller: the model cannot read anyone else's order.
  async function runTool(user, name, input) {
    if (name === 'list_my_orders') {
      const where = user.role === 'admin' ? '' : 'WHERE customer_id=$1';
      return db.q(`SELECT id,status,created_at FROM orders ${where} ORDER BY created_at DESC LIMIT 5`, where ? [user.sub] : []);
    }
    const o = await orders.getFor(user, input.order_id);
    const ctx = await eta.context(o);
    return {
      order_id: o.id, status: o.status, payment_status: o.payment_status, total: Number(o.total),
      rider_assigned: !!o.rider_id, eta_seconds: eta.seconds(o, ctx.rider, ctx.held),
      placed_at: o.created_at, ready_at: o.ready_at, picked_up_at: o.picked_up_at, delivered_at: o.delivered_at,
      delay: classifyDelay(o, cfg.prepMinutes),
    };
  }

  async function template(user, question, orderId) {
    const tool_calls = [];
    if (!orderId) {
      const list = await runTool(user, 'list_my_orders');
      tool_calls.push('list_my_orders');
      orderId = (list.find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status)) ?? list[0])?.id;
      if (!orderId) return { answer: 'I could not find any orders on your account.', order: null, tool_calls };
    }
    const d = await runTool(user, 'get_order', { order_id: orderId });
    tool_calls.push('get_order');
    let answer = `Your order ${TEXT[d.status]}.`;
    if (d.eta_seconds != null) answer += ` Estimated arrival in about ${Math.max(1, Math.round(d.eta_seconds / 60))} minutes.`;
    if (/late|delay|long|why/i.test(question))
      answer += d.delay.late ? ` It is running late because ${d.delay.detail}.` : ` I see no delay: ${d.delay.detail}.`;
    return { answer, order: d, tool_calls };
  }

  async function llm(user, question, orderId) {
    const messages = [{ role: 'user', content: orderId ? `${question}\n(Order id: ${orderId})` : question }];
    const tool_calls = [];
    let order = null;
    for (let turn = 0; turn < 4; turn++) {
      const res = await fetch(`${cfg.anthropicUrl}/v1/messages`, {
        method: 'POST', signal: AbortSignal.timeout(10000),
        headers: { 'content-type': 'application/json', 'x-api-key': cfg.anthropicKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: cfg.supportModel, max_tokens: 1000, tools: TOOLS, messages,
          system: 'You are food delivery support. State order facts only from tool results from this conversation. Always call get_order before answering about an order. Never guess a status, time or cause. Answer in at most 3 sentences.',
        }),
      });
      if (!res.ok) throw new Error(`model API ${res.status}`);
      const data = await res.json();
      messages.push({ role: 'assistant', content: data.content });
      const uses = data.content.filter((b) => b.type === 'tool_use');
      if (!uses.length) {
        const answer = data.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
        if (!answer || !order || contradicts(answer, order.status)) throw new Error('ungrounded answer');
        return { answer, order, tool_calls };
      }
      const results = [];
      for (const u of uses) {
        let content, is_error = false;
        try {
          const out = await runTool(user, u.name, u.input);
          if (u.name === 'get_order') order = out;
          content = JSON.stringify(out);
        } catch { content = 'Order not found'; is_error = true; }
        tool_calls.push(u.name);
        results.push({ type: 'tool_result', tool_use_id: u.id, content, is_error });
      }
      messages.push({ role: 'user', content: results });
    }
    throw new Error('too many tool turns');
  }

  return async function ask(user, { question, order_id }) {
    if (order_id) await orders.getFor(user, order_id).catch(() => fail(404, 'NOT_FOUND', 'Order not found'));
    if (cfg.anthropicKey) {
      try { return { ...(await llm(user, question, order_id)), source: 'llm' }; }
      catch (e) { log.error(`support fallback: ${e.message}`); }
    }
    return { ...(await template(user, question, order_id)), source: 'rules' };
  };
}
