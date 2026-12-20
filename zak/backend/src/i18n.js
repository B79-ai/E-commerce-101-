// Two base languages: English (en) and Burmese (my, Myanmar Unicode — not Zawgyi).
// Which language a person sees:
//   1. what they chose in the app (accounts.language / customers.language),
//   2. else the X-Lang header the mini app sends, or Accept-Language,
//   3. else Telegram's language_code (my → Burmese),
//   4. else English.
// Numbers, prices (Ks), phone numbers, codes (TXN-…, A31) stay in Western digits in both languages,
// so they match receipts, bank transfers and what people type.

export const LANGS = ['en', 'my'];

/** 'my' for Burmese-looking values (my, my-MM, mm, burmese), 'en' for other known values, else null. */
export function normLang(v) {
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  if (!s) return null;
  if (/^(my|mm|bur|burmese|myanmar)\b/.test(s) || s.startsWith('my-')) return 'my';
  return 'en';
}

/** Express middleware: sets req.lang from the headers; login refines it with the saved choice (see auth.js). */
export function langMiddleware(req, _res, next) {
  req.xLang = normLang(req.get('x-lang'));                       // the mini app sends the chosen language
  const al = String(req.get('accept-language') || '').split(',')[0];
  req.acceptLang = al ? normLang(al) : null;
  req.lang = req.xLang ?? req.acceptLang ?? 'en';
  next();
}

/** After we know who it is: X-Lang, then their saved choice, then Telegram's language, then Accept-Language. */
export function refineLang(req, saved, telegramCode) {
  req.lang = req.xLang ?? normLang(saved) ?? (normLang(telegramCode) === 'my' ? 'my' : null) ?? req.acceptLang ?? 'en';
}

// ───────────── Error messages ─────────────
// The English text stays the key. Messages with numbers or names in them fall back to English.
const ERRORS_MY = {
  'Please log in': 'အကောင့်သို့ ဝင်ပါ',
  'Your session has expired, please log in again': 'ဝင်ထားချိန် ကုန်သွားပါပြီ။ ပြန်ဝင်ပါ',
  'Open the shop from Telegram to continue': 'ဆက်လုပ်ရန် Telegram မှ ဆိုင်ကို ဖွင့်ပါ',
  'Not allowed': 'ခွင့်မပြုပါ',
  'This account is suspended': 'ဤအကောင့်ကို ယာယီပိတ်ထားပါသည်',
  'Verify your mobile number first': 'ဖုန်းနံပါတ်ကို အရင် အတည်ပြုပါ',
  'Not found': 'ရှာမတွေ့ပါ',
  'Invalid JSON body': 'ပို့ထားသော အချက်အလက် မှားနေပါသည်',
  'Request is too large': 'ပို့သော အချက်အလက် အရမ်းကြီးနေပါသည်',
  'Already exists': 'ရှိပြီးသား ဖြစ်ပါသည်',
  'Invalid value': 'တန်ဖိုး မမှန်ပါ',
  'Referenced item does not exist': 'ရည်ညွှန်းထားသော အရာ မရှိပါ',
  'Internal server error': 'စနစ်တွင် အမှားဖြစ်နေပါသည်။ ခဏနေ ပြန်ကြိုးစားပါ',
  'That username is already taken': 'ဤအသုံးပြုသူအမည်ကို အခြားသူ ယူထားပြီးပါပြီ',
  'That email is already registered': 'ဤအီးမေးလ်ဖြင့် စာရင်းသွင်းထားပြီးပါပြီ',
  'That mobile number is already registered': 'ဤဖုန်းနံပါတ်ဖြင့် စာရင်းသွင်းထားပြီးပါပြီ',
  'That Telegram account is already linked': 'ဤ Telegram အကောင့်ကို ချိတ်ဆက်ထားပြီးပါပြီ',
  'That shop link is already taken': 'ဤဆိုင်လင့်ခ်ကို အခြားဆိုင် ယူထားပြီးပါပြီ',
  'You already have a shop': 'သင့်တွင် ဆိုင်တစ်ဆိုင် ရှိပြီးပါပြီ',
  'That SKU is already used in your shop': 'ဤ SKU ကို သင့်ဆိုင်တွင် သုံးထားပြီးပါပြီ',
  'That identity number is already used in your shop': 'ဤမှတ်ပုံတင်နံပါတ်ကို သင့်ဆိုင်တွင် သုံးထားပြီးပါပြီ',
  'A delivery already exists for this order': 'ဤအော်ဒါအတွက် ပို့ဆောင်မှု ရှိပြီးပါပြီ',
  'Shop not found': 'ဆိုင်ကို ရှာမတွေ့ပါ',
  'Order not found': 'အော်ဒါကို ရှာမတွေ့ပါ',
  'Product not found': 'ပစ္စည်းကို ရှာမတွေ့ပါ',
  'Takeaway order not found': 'ပါဆယ်အော်ဒါကို ရှာမတွေ့ပါ',
  'Table not found': 'စားပွဲကို ရှာမတွေ့ပါ',
  'Transaction not found': 'အရောင်းအဝယ်ကို ရှာမတွေ့ပါ',
  'Set up your shop first': 'ဆိုင်ကို အရင် စီစဉ်ပါ',
  'The shop is closed right now': 'ဆိုင် ယခု ပိတ်ထားပါသည်',
  'This shop does not take takeaway orders': 'ဤဆိုင်တွင် ပါဆယ်အော်ဒါ မလက်ခံပါ',
  'Some items are no longer on the menu — refresh': 'ပစ္စည်းအချို့ မီနူးတွင် မရှိတော့ပါ — ပြန်ဖွင့်ကြည့်ပါ',
  'Sold out': 'ကုန်သွားပါပြီ',
  'That role is not in your shop': 'ဤရာထူးသည် သင့်ဆိုင်တွင် မရှိပါ',
  'A role with this name already exists': 'ဤအမည်ဖြင့် ရာထူး ရှိပြီးသားဖြစ်သည်',
  'Role not found': 'ရာထူးကို ရှာမတွေ့ပါ',
  'Someone has (or had) this role — give them another role first': 'ဤရာထူးကို တစ်စုံတစ်ယောက် ကိုင်ထား(ခဲ့)သည် — သူတို့ကို အခြားရာထူး အရင်ပေးပါ',
  'This person is already in your team': 'ဤသူသည် သင့်အဖွဲ့တွင် ရှိပြီးသားဖြစ်သည်',
  'Team member not found': 'အဖွဲ့ဝင်ကို ရှာမတွေ့ပါ',
  'This person has already joined': 'ဤသူ အဖွဲ့သို့ ဝင်ပြီးပါပြီ',
  'This person has not joined yet': 'ဤသူ အဖွဲ့သို့ မဝင်ရသေးပါ',
  'This invite has expired or was already used — ask the shop owner for a new one': 'ဤဖိတ်ကြားချက် သက်တမ်းကုန်သွားပြီ သို့မဟုတ် သုံးပြီးသား ဖြစ်သည် — ဆိုင်ပိုင်ရှင်ထံ အသစ်တောင်းပါ',
  'Only the shop owner can do this': 'ဆိုင်ပိုင်ရှင်သာ ဤအရာကို လုပ်နိုင်သည်',
  'Not enough in stock': 'လက်ကျန် မလုံလောက်ပါ',
  'Sale not found': 'အရောင်းကို ရှာမတွေ့ပါ',
  'items must be a list of 1–100 products': 'ပစ္စည်း ၁ ခုမှ ၁၀၀ ခုအထိ ထည့်ပါ',
  'The same product is listed twice — add the quantities together': 'ပစ္စည်းတစ်ခုတည်း နှစ်ကြိမ် ပါနေသည် — အရေအတွက်ကို ပေါင်းထည့်ပါ',
  'Some products are not in your shop or are switched off — refresh': 'ပစ္စည်းအချို့ သင့်ဆိုင်တွင် မရှိ သို့မဟုတ် ပိတ်ထားသည် — ပြန်ဖွင့်ကြည့်ပါ',
  'That selling unit does not belong to the product': 'ဤရောင်းယူနစ်သည် ဤပစ္စည်းနှင့် မသက်ဆိုင်ပါ',
  'That selling unit is not sold any more': 'ဤရောင်းယူနစ်ကို မရောင်းတော့ပါ',
  'The discount is more than the sale': 'လျှော့စျေးသည် ရောင်းငွေထက် များနေသည်',
  'A sale on credit needs the buyer’s name or phone': 'အကြွေးရောင်းရန် ဝယ်သူ၏ အမည် သို့မဟုတ် ဖုန်းနံပါတ် လိုအပ်သည်',
  'credit_due_date is only for sales on credit': 'ပေးရမည့်ရက်သည် အကြွေးရောင်းခြင်းအတွက်သာ ဖြစ်သည်',
  'sold_at can’t be in the future': 'ရောင်းချိန်သည် အနာဂတ် မဖြစ်ရပါ',
  'sold_at can be at most 30 days ago': 'ရောင်းချိန်သည် ရက် ၃၀ အတွင်း ဖြစ်ရမည်',
  'unit_qty can have at most 3 decimals': 'အရေအတွက်တွင် ဒသမ ၃ နေရာအထိသာ ရှိရမည်',
  'That quantity does not fit the unit’s steps': 'ဤအရေအတွက်သည် ယူနစ်၏ အဆင့်နှင့် မကိုက်ညီပါ',
  'That quantity is not a whole number of stock units': 'ဤအရေအတွက်သည် လက်ကျန်ယူနစ် အပြည့် မဖြစ်ပါ',
  'This sale is too large to record at once': 'ဤအရောင်းသည် တစ်ကြိမ်တည်း မှတ်ရန် ကြီးလွန်းသည်',
  'The pickup code does not match this order': 'လာယူမည့်ကုဒ်သည် ဤအော်ဒါနှင့် မကိုက်ညီပါ',
  'This table has no open bill': 'ဤစားပွဲတွင် ဖွင့်ထားသော ဘေလ် မရှိပါ',
  'Some rounds are not confirmed yet — confirm or cancel them first': 'အော်ဒါအချို့ မအတည်ပြုရသေးပါ — အရင် အတည်ပြု သို့မဟုတ် ပယ်ဖျက်ပါ',
  'The parcel has already been picked up': 'ပါဆယ်ကို လာယူသွားပြီးပါပြီ',
  'No open credit with this number': 'ဤနံပါတ်ဖြင့် အကြွေး မရှိပါ',
  'Unknown report — this paper was not issued by Zak': 'မသိသော အစီရင်ခံစာ — ဤစာရွက်ကို Zak မှ ထုတ်ပေးခြင်း မဟုတ်ပါ',
  'This handback is already confirmed': 'ဤငွေအပ်နှံမှုကို အတည်ပြုပြီးပါပြီ',
  'Handback not found': 'ငွေအပ်နှံမှုကို ရှာမတွေ့ပါ',
  'Wrong code': 'ကုဒ် မှားနေပါသည်',
  'Wrong login or password': 'အသုံးပြုသူအမည် သို့မဟုတ် စကားဝှက် မှားနေပါသည်',
  'Delivery not found': 'ပို့ဆောင်မှုကို ရှာမတွေ့ပါ',
  'Report not found': 'အစီရင်ခံစာကို ရှာမတွေ့ပါ',
  'File not found': 'ဖိုင်ကို ရှာမတွေ့ပါ',
  'Unknown report': 'မသိသော အစီရင်ခံစာ',
  'Unknown merchant QR code': 'မသိသော ဆိုင် QR ကုဒ်',
  'Your verification is not approved yet': 'သင့်အတည်ပြုချက်ကို မခွင့်ပြုရသေးပါ',
  'Your shop is not verified yet': 'သင့်ဆိုင်ကို မအတည်ပြုရသေးပါ',
  'Turn on dine-in for your shop first': 'ဆိုင်တွင် ဆိုင်ထိုင်စားခြင်းကို အရင် ဖွင့်ပါ',
  'This table QR is not valid': 'ဤစားပွဲ QR ကုဒ် မမှန်ပါ',
  'This table QR is not in use any more — ask the staff for help': 'ဤစားပွဲ QR ကုဒ်ကို မသုံးတော့ပါ — ဝန်ထမ်းကို အကူအညီတောင်းပါ',
  'This table has no QR code yet — make a new code': 'ဤစားပွဲတွင် QR ကုဒ် မရှိသေးပါ — ကုဒ်အသစ် ပြုလုပ်ပါ',
  'This shop is closed right now': 'ဤဆိုင် ယခု ပိတ်ထားပါသည်',
  'password must be at least 8 characters': 'စကားဝှက်သည် အနည်းဆုံး စာလုံး ၈ လုံး ရှိရပါမည်',
  'address_id is not one of your saved addresses': 'ရွေးထားသော လိပ်စာသည် သင်သိမ်းထားသော လိပ်စာ မဟုတ်ပါ',
  'quantity can be at most 99 per product': 'ပစ္စည်းတစ်မျိုးလျှင် အများဆုံး ၉၉ ခုသာ မှာနိုင်ပါသည်',
  'language must be en or my': 'ဘာသာစကားသည် en သို့မဟုတ် my ဖြစ်ရပါမည်',
};

/** Translate an error message for the person's language; unknown messages stay English. */
export function errorText(message, lang) {
  if (lang === 'my' && ERRORS_MY[message]) return ERRORS_MY[message];
  return message;
}

// ───────────── Order and delivery status names ─────────────
export const STATUS = {
  en: {
    placed: 'Placed', confirmed: 'Confirmed', preparing: 'Preparing', ready: 'Ready', served: 'Served',
    out_for_delivery: 'Out for delivery', delivered: 'Delivered', picked_up: 'Picked up', cancelled: 'Cancelled', returned: 'Returned',
    ongoing: 'Ongoing', processing: 'Processing', done: 'Done', sold: 'Sold', paid: 'Paid',
  },
  my: {
    placed: 'မှာယူပြီး', confirmed: 'အတည်ပြုပြီး', preparing: 'ပြင်ဆင်နေသည်', ready: 'အသင့်ဖြစ်ပြီ', served: 'ချပေးပြီး',
    out_for_delivery: 'ပို့ဆောင်နေသည်', delivered: 'ပို့ပြီး', picked_up: 'လာယူပြီး', cancelled: 'ပယ်ဖျက်ပြီး', returned: 'ပြန်ပို့ပြီး',
    ongoing: 'စောင့်ဆိုင်းဆဲ', processing: 'လုပ်ဆောင်နေဆဲ', done: 'ပြီးဆုံး', sold: 'ရောင်းပြီး', paid: 'ငွေချေပြီး',
  },
};
export const statusText = (status, lang) => STATUS[lang]?.[status] ?? STATUS.en[status] ?? status;

// ───────────── Telegram bot messages (notifications) ─────────────
const ks = (c) => (c == null ? '' : `${Number(c).toLocaleString('en-US')} Ks`);
const MESSAGES = {
  order_placed: { en: (p) => `New order #${p.order_id}${p.total_cents != null ? ` · ${ks(p.total_cents)}` : ''}`,
                  my: (p) => `အော်ဒါအသစ် #${p.order_id}${p.total_cents != null ? ` · ${ks(p.total_cents)}` : ''}` },
  order_confirmed: { en: (p) => `Your order #${p.order_id} is confirmed`, my: (p) => `သင့်အော်ဒါ #${p.order_id} ကို အတည်ပြုပြီးပါပြီ` },
  order_cancelled: { en: (p) => `Your order #${p.order_id} was cancelled`, my: (p) => `သင့်အော်ဒါ #${p.order_id} ကို ပယ်ဖျက်လိုက်ပါသည်` },
  order_out_for_delivery: { en: (p) => `Your order #${p.order_id} is on the way`, my: (p) => `သင့်အော်ဒါ #${p.order_id} လမ်းတွင် ရှိနေပါပြီ` },
  order_delivered: { en: (p) => `Your order #${p.order_id} was delivered. Thank you!`, my: (p) => `သင့်အော်ဒါ #${p.order_id} ရောက်ရှိပြီးပါပြီ။ ကျေးဇူးတင်ပါသည်!` },
  takeaway_order: { en: (p) => `New takeaway ${p.pickup_code}${p.total_cents != null ? ` · ${ks(p.total_cents)}` : ''}`,
                    my: (p) => `ပါဆယ်အော်ဒါအသစ် ${p.pickup_code}${p.total_cents != null ? ` · ${ks(p.total_cents)}` : ''}` },
  takeaway_ready: { en: (p) => `Your order ${p.pickup_code} is ready — show this code at the counter`,
                    my: (p) => `သင့်အော်ဒါ ${p.pickup_code} အသင့်ဖြစ်ပါပြီ — ကောင်တာတွင် ဤကုဒ်ကို ပြပါ` },
  takeaway_cancelled: { en: (p) => `Your takeaway ${p.pickup_code} was cancelled`, my: (p) => `သင့်ပါဆယ်အော်ဒါ ${p.pickup_code} ကို ပယ်ဖျက်လိုက်ပါသည်` },
  table_order: { en: (p) => `New order from table ${p.table ?? p.table_label ?? ''}`.trim(), my: (p) => `စားပွဲ ${p.table ?? p.table_label ?? ''} မှ အော်ဒါအသစ်`.trim() },
  table_bill: { en: (p) => `Table ${p.table ?? p.table_label ?? ''} asks for the bill`, my: (p) => `စားပွဲ ${p.table ?? p.table_label ?? ''} က ဘေလ် တောင်းနေပါသည်` },
  table_waiter: { en: (p) => `Table ${p.table ?? p.table_label ?? ''} calls a waiter`, my: (p) => `စားပွဲ ${p.table ?? p.table_label ?? ''} က စားပွဲထိုး ခေါ်နေပါသည်` },
  parcels_picked_up: { en: () => 'Your parcels were picked up by the delivery person', my: () => 'ပို့ဆောင်သူက သင့်ပါဆယ်များကို လာယူသွားပါပြီ' },
  delivery_delivered: { en: () => 'A parcel was delivered', my: () => 'ပါဆယ်တစ်ခု ပို့ပြီးပါပြီ' },
  delivery_failed: { en: (p) => `A parcel could not be delivered${p.reason ? `: ${p.reason}` : ''}`, my: (p) => `ပါဆယ်တစ်ခု မပို့နိုင်ပါ${p.reason ? `: ${p.reason}` : ''}` },
  delivery_comment: { en: () => 'New comment on a delivery', my: () => 'ပို့ဆောင်မှုတွင် မှတ်ချက်အသစ် ရှိပါသည်' },
  handback_waiting_confirmation: { en: (p) => `Cash hand-back waiting for you to confirm${p.cash_due_cents != null ? ` · ${ks(p.cash_due_cents)}` : ''}`,
                                   my: (p) => `ငွေအပ်နှံမှု သင့်အတည်ပြုချက် စောင့်နေပါသည်${p.cash_due_cents != null ? ` · ${ks(p.cash_due_cents)}` : ''}` },
  handback_report: { en: () => 'Cash hand-back confirmed', my: () => 'ငွေအပ်နှံမှု အတည်ပြုပြီးပါပြီ' },
  return_requested: { en: (p) => `Return requested for order #${p.order_id}`, my: (p) => `အော်ဒါ #${p.order_id} အတွက် ပြန်အပ်ရန် တောင်းဆိုထားပါသည်` },
  return_approved: { en: () => 'Your return was approved', my: () => 'သင့်ပစ္စည်းပြန်အပ်မှုကို လက်ခံပြီးပါပြီ' },
  return_rejected: { en: () => 'Your return was not accepted', my: () => 'သင့်ပစ္စည်းပြန်အပ်မှုကို လက်မခံပါ' },
  return_refunded: { en: () => 'Your refund was paid', my: () => 'ငွေပြန်အမ်းပြီးပါပြီ' },
  verification_approved: { en: () => 'Your account is verified — welcome to Zak!', my: () => 'သင့်အကောင့်ကို အတည်ပြုပြီးပါပြီ — Zak မှ ကြိုဆိုပါသည်!' },
  verification_rejected: { en: () => 'Your verification was not accepted — please check and send again', my: () => 'သင့်အတည်ပြုချက်ကို လက်မခံပါ — စစ်ဆေးပြီး ပြန်ပို့ပါ' },
};

/** The text the Telegram bot sends for a notification, in the person's language. */
export function notificationText(type, payload = {}, lang = 'en') {
  const m = MESSAGES[type];
  if (!m) return lang === 'my' ? 'Zak တွင် အသစ် ရှိပါသည်' : 'You have an update on Zak';
  return (m[lang] ?? m.en)(payload);
}
export const notificationTypes = () => Object.keys(MESSAGES);
