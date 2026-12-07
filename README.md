# Gyaan Hub backend (Render free)

Ek hi service: `/api/health`, promo code, Razorpay payment. Firestore mai `subs/{uid}` wahi format mai likhta hai jo `sub.js` padhta hai, to blue tick apne aap chalu ho jata hai.

## Endpoints
| Route | Kaam |
|---|---|
| GET `/api/health` | UptimeRobot ping |
| POST `/api/promo/redeem` | `{code}` -> Premium (Rs 49 features + tick) bina payment |
| POST `/api/pay/create-order` | `{plan}` -> Razorpay order (price server pe tay hai) |
| POST `/api/pay/verify` | payment ke baad signature check, plan chalu |
| POST `/api/pay/webhook` | Razorpay khud bulata hai (backup, agar user tab band kar de) |

Browser se calls mai header `Authorization: Bearer <Firebase ID token>` jata hai; `backend-client.js` ye khud karta hai.

## Setup (ek baar)
1. **GitHub:** naya repo `gyaan-backend` banao, ye saari files daalo (website wale repo mai nahi).
2. **Firebase key:** Firebase Console > Project settings > Service accounts > Generate new private key. Poori JSON ko Render ke `FIREBASE_SERVICE_ACCOUNT` mai paste karo. **Ye JSON kabhi GitHub / zip / chat mai mat daalna.**
3. **Render:** New > Web Service > repo chuno. Build `npm install`, Start `npm start`, Instance **Free**, Health Check Path `/api/health`.
4. **Environment:** `.env.example` ki saari values Render > Environment mai daalo.
5. **Razorpay:** Settings > API Keys se key id/secret lo. Webhooks > Add: URL `https://TUMHARA-APP.onrender.com/api/pay/webhook`, event `payment.captured`, secret wahi jo `RAZORPAY_WEBHOOK_SECRET` mai hai. Payment capture ko Automatic rakho.
6. **UptimeRobot:** HTTP monitor, URL `https://TUMHARA-APP.onrender.com/api/health`, interval 5 min.
7. **Website:** site ke folder mai `backend-client.js` pehle se hai (nayi zip mai). Usme `API_URL` mai apna Render address daalo. Jab tak ye badla nahi, Settings mai promo box aur "Pay online" button chhupe rehte hain.

## Test
```
curl https://TUMHARA-APP.onrender.com/api/health
```
`{"status":"ok"}` aana chahiye. Phir site se ek promo code try karo; Firestore mai `subs/<uid>` banna chahiye.

## Dhyan
- Free plan mai sirf **ek** service 24x7 jagi rakh sakte ho (750 hours/month).
- Server pe files mat rakho, sab Firestore mai.
- Chalta hua **paid Premium** wale ko promo nahi lagta. Doosre plan wale ko promo gift Premium bana deta hai.
- Naye Firestore collections `payments`, `promoUses`, `promoCounts` sirf server likhta hai (Admin SDK rules ko bypass karta hai), rules badalne ki zaroorat nahi.
