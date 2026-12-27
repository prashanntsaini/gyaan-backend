# Deploy karne ke steps (Firebase ke bina)

## 1. Render > Environment (backend)
| Naam | Kya daalna hai |
|---|---|
| SITE_ORIGINS | https://prashantsaini.runs-on.dev |
| SUPERTOKENS_CONNECTION_URI, SUPERTOKENS_API_KEY | supertokens.com ke managed core se |
| DB_ENDPOINT, DB_REGION, DB_BUCKET, DB_KEY_ID, DB_SECRET | Backblaze B2 (private bucket). Khali chhodo to TIGRIS_* use hote hain; dono na hon to server chalega par data redeploy par mit jayega |
| TIGRIS_ACCESS_KEY_ID, TIGRIS_SECRET_ACCESS_KEY, TIGRIS_BUCKET | file upload ke liye |
| ADMIN_UIDS | pehle khali; neeche step 3 |
| RAZORPAY_*, PROMO_CODES | pehle jaisa |
| GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET | sirf "Continue with Google" ke liye |

DATABASE_URL ab nahi chahiye. Sirf EK instance chalao (do server ek hi snapshot par likhenge to data mit sakta hai).

## 2. Code
Pehle backend deploy karo, `https://<backend>/api/health` par `"db":"ram"` dikhe, phir website.
Website repo se purani files (auth rules, worker.js, push.js waghera) bhi delete karna.
Backend URL badle to `net.js` aur `backend-client.js` mai badlo.

## 3. Admin
Website par signup karo, admin.html kholo, wahan dikha UID ADMIN_UIDS mai daal kar redeploy karo.

## 4. Google login
Google Cloud Console > OAuth client > Authorized redirect URIs mai add karo:
https://prashantsaini.runs-on.dev/login.html

## 5. Backblaze B2
1. Private bucket banao, phir Application Key (usi bucket ke liye, Read and Write).
2. DB_BUCKET = bucket naam, DB_KEY_ID = keyID, DB_SECRET = applicationKey,
   DB_ENDPOINT = bucket page wala endpoint (jaise s3.us-west-004.backblazeb2.com).
3. Bucket > Lifecycle Settings > "Keep only the last version" chuno, warna har backup ki purani copy jagah bharti rahegi.
4. /api/health par "storage":"backblaze" dikhna chahiye. "temporary" dikhe to data permanent nahi hai.
