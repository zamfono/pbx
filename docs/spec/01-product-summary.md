# 1. Product Summary

Zamfono is a cloud PBX ("All-in-One Cloud-Telefonanlage") for small businesses (5–20 users). It has two parts:

- an **Asterisk** media/signaling core;
- a **Node.js** control plane that drives all call logic via **ARI** (Asterisk REST Interface) and exposes a **configuration REST API** backed by **SQLite3**.

The whole system ships as a **Docker Compose** stack.

The name Zamfono is also used for:

- the Stasis app id: `zamfono`;
- the image names: `ghcr.io/zamfono/*`;
- the database filename: `zamfono.sqlite3`;
- the webhook signature header: `X-Zamfono-Signature`.

Target customer:

| Profile | Details |
| --- | --- |
| Company size | Small businesses, 5–20 users |
| Decision maker | Non-technical (office manager, business owner, IT contact) |
| Work environment | Office & home office, no VPN/Citrix |
| Primary devices | Desktop & mobile (native apps) |
| Budget | Cost-conscious |

Guiding principle: *Enterprise telephony without enterprise complexity.*
