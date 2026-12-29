// Legal/contact page copy (structured sections; parity checked in
// i18n.test.ts). {email} in contact bullets is filled by the page.
export const legalEn = {
  "links": {
    "/customer/support/new/": "the support ticket form",
    "/refund/": "the refund page",
    "/customer/support/": "the support page",
    "/customer/sessions/": "your sessions page",
    "/status/": "the status page",
    "/faq/": "the FAQ page",
    "/services/#guide": "the choosing guide",
    "/privacy/#cookies": "the cookie table in the Privacy Policy",
    "/privacy/#retention": "the retention section in the Privacy Policy",
    "/privacy/#sharing": "the third-party sharing section in the Privacy Policy",
    "/faq/#faq-q27": "the vulnerability-reporting question on the FAQ page",
    "/faq/#faq-q28": "the accessibility question on the FAQ page",
    "/faq/#faq-q29": "the third-party and DPA question on the FAQ page",
    "/faq/#faq-q30": "the charts and resource-history question on the FAQ page",
    "/faq/#faq-q31": "the server clone and template question on the FAQ page",
    "/faq/#faq-q32": "the custom domain and HTTPS question on the FAQ page",
    "/faq/#faq-q33": "the payment dispute (chargeback) question on the FAQ page",
    "/faq/#faq-q34": "the age and parents question on the FAQ page",
    "/faq/#faq-q35": "the copyright and DMCA report question on the FAQ page",
    "/customer/support/new/?department=Technical&subject=%5BNh%C3%A2n%20b%E1%BA%A3n%5D%20": "the [Clone] ticket form",
    "/customer/support/new/?department=Technical&subject=%5BClone%5D%20": "the [Clone] ticket form",
    "/customer/support/new/?department=Technical&subject=%5BSecurity%5D%20": "the [Security] ticket form",
    "/customer/support/new/?department=Technical&subject=%5BAccessibility%5D%20": "the [Accessibility] ticket form",
    "/customer/support/new/?department=Technical&subject=%5BData%5D%20": "the [Data] ticket form",
    "/customer/support/new/?department=Billing&subject=%5BTranh%20ch%E1%BA%A5p%5D%20": "the [Dispute] ticket form",
    "/customer/support/new/?department=Billing&subject=%5BDispute%5D%20": "the [Dispute] ticket form",
    "/customer/support/new/?department=Billing&subject=%5BTu%E1%BB%95i%5D%20": "the [Age] ticket form",
    "/customer/support/new/?department=Billing&subject=%5BAge%5D%20": "the [Age] ticket form",
    "/customer/support/new/?department=Other&subject=%5BB%E1%BA%A3n%20quy%E1%BB%81n%5D%20": "the [Copyright] ticket page",
    "/customer/support/new/?department=Other&subject=%5BCopyright%5D%20": "the [Copyright] ticket page",
    "/customer/support/new/?department=Technical&subject=%5BPerformance%5D%20": "the [Performance] ticket form",
    "/customer/support/new/?department=Technical&subject=%5BB%E1%BA%A3o%20m%E1%BA%ADt%5D%20": "the [Security] ticket form",
    "/customer/support/new/?department=Technical&subject=%5BTr%E1%BB%A3%20n%C4%83ng%5D%20": "the [Accessibility] ticket form",
    "/customer/support/new/?department=Technical&subject=%5BD%E1%BB%AF%20li%E1%BB%87u%5D%20": "the [Data] ticket form",
    "/customer/support/new/?department=Technical&subject=%5BHi%E1%BB%87u%20n%C4%83ng%5D%20": "the [Performance] ticket form"
  },
  "terms": {
    "title": "Terms of Service — Micahost",
    "description": "Terms for Micahost game server, code/bot, hosting and Cloud VPS services.",
    "eyebrow": "Legal",
    "heading": "Terms of Service",
    "updated": "Last updated: December 2026",
    "lead": "Rules covering billing, play sessions, play hours, code/bot limits, and service operation at Micahost.",
    "sections": [
      {
        "title": "1. Account & Order Acceptance",
        "paragraphs": [
          "Customers must provide accurate contact information and keep account credentials secure. The service is provisioned after payment is confirmed; if no machine is free, Micahost states the wait or refunds under the refund policy."
        ],
        "bullets": [
          "Account security: Micahost does not yet offer authenticator-app two-factor authentication (TOTP) or recovery codes that customers can switch on per account, and it does not send new-sign-in email alerts. New passwords are 8–128 characters and hashed one-way with Argon2id; sign-in, registration and password reset are rate-limited, with a bot check when the system has one enabled. A sign-in session lasts at most 7 days; customers can see active sessions and sign-in history on the account page, sign out one other device or all other devices, and changing the password signs out the other sessions. Micahost can switch on a 6-digit email OTP for every account at sign-in (expiry per configuration, 10 minutes by default) — a system-wide setting, not a per-account option; while it is on, a new registration must also enter the OTP sent to that email. Micahost admin/staff accounts always pass an emailed OTP before entering the admin area regardless of that switch, and must complete email enrollment with that code the first time. Registering with email/password does not require verifying the email first; the password-reset link is sent only to the account email, is valid for 30 minutes, works once, and resetting signs out every old session. If access to the account inbox is lost, Micahost has not published an alternative recovery process, and the panel has no self-serve account-deletion or full account-data export button yet. Customers must not share their password, OTP code or reset link with anyone, including someone claiming to be support.",
          "Age and parents: Micahost does not currently publish a minimum age to register or buy, does not ask for a date of birth, does not check age, and does not collect parent or guardian consent at registration, checkout or payment; Micahost also has no age-rating labels per game and no parental controls. The account holder is responsible for everything done with their account, including wallet and invoices, even when someone else paid.",
          "A parent or guardian who wants a child's service stopped, account locked, or a refund considered should send a Billing ticket at /customer/support/new/?department=Billing&subject=%5BAge%5D%20 (signing in with that account is required) or use a support email if the contact page shows one. Micahost has not published a parent-request account closure/deletion process or a fixed document list, must verify before locking an account or refunding someone who is not the account holder, and refunds still follow the refund policy. Do not send passwords, OTP codes, PINs or identity documents unless asked. Details at /faq/#faq-q34.",
        ]
      },
      {
        "title": "2. Payment & Expiry",
        "paragraphs": [
          "Payments are in VND via VietQR bank transfer (SePay), the Micahost wallet, or methods currently enabled (scratch cards, PayPal, or crypto when turned on; available methods are shown before you pay)."
        ],
        "bullets": [
          "Unpaid invoices expire automatically at the due timestamp shown on the invoice.",
          "A VietQR transfer with the invoice code is matched automatically when the bank reports it, and the service then enters the provisioning queue. Underpayment: the amount received accumulates toward the invoice — pay the remainder with the same transfer note before the due time shown on the invoice; if the invoice expires before you top up, the amount received is credited to your Micahost wallet. Overpayment, or money arriving for an already-paid, cancelled or expired invoice, is credited to your Micahost wallet. Wrong transfer note: the money enters Micahost\u2019s reconciliation queue instead of vanishing silently; open a ticket at /customer/support/new/ with the invoice number, transaction reference, amount and transfer time for manual reconciliation.",
          "Monthly plan upgrades: an active monthly service still in term can move up to a bigger plan of the same game/runtime and location in the client area (an upgrade never changes game/runtime or reinstalls). An expired free code plan, or one suspended for expiry, can still upgrade in place to a paid plan to keep the workspace, charged the full first paid term with expiry restarting at payment; suspension for any other reason cannot upgrade. You pay the price difference between the two plans for the days left in the current term (term discount included where it applies), rounded to the nearest 1,000 VND with a 1,000 VND minimum; the panel shows the amount before the invoice is created. Your world, data, server address and expiry date stay the same; the new price applies from the next renewal. Upgrades only — mid-term downgrades are not supported yet; pay-by-play-hour and session services do not use this upgrade path (pick a different plan when booking the next session or rental). If the service expires or is suspended before the upgrade invoice is paid, or monthly quota is full when payment lands, or the service was renewed or changed plan before the upgrade invoice is paid (so the amount no longer matches the days left), the amount paid is credited to your Micahost wallet instead of applying the upgrade — create a new upgrade invoice for the days left.",
          "Pre-order plans state the estimated delivery window before you confirm the order.",
          "Prices, tax, fees and documents: listed prices and the invoice total are what the customer pays; Micahost adds no VAT or payment fee on top for VietQR or wallet-balance payments. A setup fee (where a plan has one) is shown separately in the order summary, charged once on the first order and not again at renewal; coupon codes apply to the plan price, not to the setup fee; at most one code per order, and a first-month promo code discounts only the first month under the conditions shown on the order page and does not apply to renewals, upgrades, play sessions, session bundles, pay-by-play plans or the free plan. Micahost does not currently run a friend-referral, affiliate/commission or loyalty-points program; split-bill invite links, wake links and recipe share codes create no reward for the sender. Scratch-card wallet top-ups (when open) credit part of the card face value at the percentage shown in the wallet before you submit the card; PayPal payments (when open) may include a gateway fee at the percentage shown on the invoice before you confirm; crypto payments (when open) may include a conversion fee at the percentage shown on the invoice, already included in the coin amount to send. The document in the customer area is an internal Micahost payment receipt, not a VAT invoice; Micahost does not currently issue VAT/tax e-invoices, including on ticket request."
        ]
      },
      {
        "title": "3. Acceptable Use Policy",
        "paragraphs": [
          "Services must not be used for unlawful activities, network attacks, or abuse that degrades shared infrastructure."
        ],
        "bullets": [
          "Strictly prohibited: DDoS/DoS attacks, unauthorized port scanning, password guessing (brute-force/credential stuffing), spam, phishing, malware or botnet distribution, crypto mining, open proxy/Tor relays or file distribution, content that breaks the law or copyright, and resource abuse (CPU, disk, bandwidth) that harms the shared node or other customers. The customer is responsible for content and traffic originating from their service, including from people given in-game permissions and from plugins/mods or code the customer installed.",
          "Reporting a security vulnerability: open a Technical ticket with a subject starting [Security], or use the support email if the contact page currently shows one (full guidance at /faq/#faq-q27). Micahost has no good-faith research (safe harbor) exception, authorized testing scope, bug bounty program or dedicated security@ mailbox yet, so the prohibitions above still apply in full: no unauthorized port scanning, password guessing or DDoS/DoS attacks, no accessing other people's data, describe reproduction steps only on your own account or server, do not paste passwords, tokens or other customers' data into the report, and do not publish vulnerability details before Micahost confirms a fix. Sending a good-faith report through those channels is not by itself a violation of this section; reports currently carry no cash reward.",
          "Copyright reports: copyright-infringing content on a customer service is banned by this section and the customer is responsible for that content. A rights holder or authorised agent reports it through an Other-department ticket at /customer/support/new/?department=Other&subject=%5BCopyright%5D%20 (a Micahost account is required) or the support email if the contact page currently shows one, including the work, proof of rights, the exact location of the reported material, and contact details.",
          "Micahost has not registered a DMCA designated agent with the U.S. Copyright Office and has no dedicated copyright mailbox, takedown form, counter-notice form, promised removal time, or repeat-infringer policy with a fixed strike count yet. Reports are reviewed manually and handled by severity and repetition as in the violation paragraph of this section; details are at /faq/#faq-q35.",
          "Enforcement and appeals: depending on severity and repetition, Micahost records a report or warning, suspends the service, terminates the service, or locks the account; active harm or a serious violation may be suspended immediately without a prior warning, and Micahost does not promise a fixed warning ladder for every case. Code/bot plans have automated monitoring: sustained CPU pinned at the plan cap (suspected mining) only files a report for human review and does not lock the account by itself; exceeding the egress cap or crash-looping gets the container throttled or stopped, with the reason recorded in the panel. When a service is suspended for a violation, the reason is shown on the service page and Micahost emails the account email; data stays intact while suspended. Appeals go through a ticket in the customer area (pick the service, state the time and your explanation or what you fixed); a locked account cannot sign in or create a ticket, so email support from the account email itself, only if the contact page currently shows an email address — if none is shown, support email is not open yet. Micahost has no separate appeal form or promised appeal response time yet; tickets are handled in the support hours on the contact page. If Micahost confirms the suspension was wrong or the cause is fixed, the service is restored if it has not expired and no other hold remains.",
          "A service terminated for a violation gets no refund for the used period (including the 72-hour first-order refund window; see the refund policy), is outside the .micasnap export window in section 4, and Micahost makes no data-recovery promise after termination; keep your own external backups of important data. A suspended game/code service (including one suspended for a violation) can still export a .micasnap file where the panel/node supports it and the section 4 download window is still open.",
          "Account and management access: the panel is for the account owner only — Micahost has no subusers or per-person panel permissions yet. Customers must not share their password; actions taken under an account are treated as the account owner's, including wallet and invoice actions. In-game rights (for example OP) are granted by the server owner inside the game and are not panel access. The friend wake link (on servers with auto-sleep enabled) only wakes the server, grants no panel access, and expires after 30 days; play hours started from the link are charged to the owner wallet under the cap setting in the panel (the default cap, a cap the owner set, or no cap if the owner removed it), and the owner can rotate or revoke the link in the panel at any time. Transfer and ownership: Micahost has no button or published process to move a service or its remaining term to another account, gift/resell a service, merge two accounts, or transfer wallet balance to another account, and does not promise to perform a transfer over a ticket; do not rely on a transfer when buying a long term, topping up, or agreeing a resale. The account page changes only display name and password yourself, with no self-serve sign-in email change form; an email-change ticket from the signed-in account itself must wait for Micahost identity/ownership verification and is not promised in advance, existing sign-in sessions are signed out when it changes, and the new email is not treated as verified. Changing the email changes who controls the whole account (every service, wallet and invoice), not one service.",
          "Network, ping and third-party attacks: plans listing Singapore run in Singapore, with ping from Vietnam estimated around 30–50ms (not yet measured on the real node, and dependent on each player\'s ISP and route); Micahost does not promise in-country ping or any specific ping level. The location printed on the plan when you order is the provisioned location; a plan listing a location other than Singapore has that location's ping. Micahost has not published or promised a dedicated DDoS-protection layer included with every plan, game and port — any attack filtering depends on the node, the infrastructure provider and per-game/port configuration in real operation. Third-party attacks can slow or interrupt a service; report them by ticket with the time, game and server address so Micahost can check, and interruption compensation, if any, follows the current SLA page."
        ]
      },
      {
        "title": "4. Backups, data export and rental expiry",
        "paragraphs": [
          "Customers are responsible for maintaining off-site backups of critical application data, especially on single-disk or non-RAID VPS plans.",
          "For game servers, the service owner can export the whole server as one .micasnap file in the panel (world and config; plugins/mods installed through the panel are recorded and re-downloaded from Modrinth on import; secret files and keys are excluded or redacted; manually uploaded jars are not in the file and the panel says so before export). The file imports into a paid same-egg service belonging to the account importing it (Minecraft must also match version/loader), so an owner can give the file to someone else to buy their own service in their account and import the data; the file carries only the snapshot data/config, not remaining term, wallet balance, invoices, address, subdomain, wake link or panel rights."
        ],
        "bullets": [
          "Active game and code/bot services on nodes that support file backups (the panel says so if a service is not supported yet) are backed up automatically every 24 hours from the egg save folders (code/bot: the data/ folder), keeping the 3 most recent; customers can create manual backups within their plan slots and download or restore them in the panel (restore stops the server, takes a safety backup before overwriting, and leaves the server stopped). Backups are an operational convenience, not a no-data-loss guarantee: an automatic backup can lag while a server sleeps for a long stretch (up to about 3 days), and suspended/expired services get no new automatic backups — keep your own .micasnap or downloaded copy of worlds that matter.",
          "Moving to Micahost: the owner of an active Minecraft Java service on a Mica Agent node can import a world .zip from a previous host in the panel (the file holds a world folder with level.dat; only world data is imported; plugins/mods/jars/scripts outside the world folder are left out, while a jar/script/executable inside the world folder means the whole file is rejected; datapacks in the world are world data and are kept, and datapack functions will run when the world loads, so only import worlds from sources you trust; Micahost shows a summary to confirm, takes a safety backup before replacing, and leaves the server stopped after import). Free subdomain address: when the game domain and DNS are enabled, each active long-term game server (hourly sessions excluded) with over 7 days of term left claims one memorable address in the panel (Minecraft Java joins without a port via an SRV record; waking a sleeping server on join happens only when wake-on-join is enabled, otherwise wake it first); renames wait 24 hours, old or released names are held for 14 days, and termination releases the address. The panel says so while the feature is not enabled — no address is promised before then.",
          "Monthly renewal (game/code; play sessions excluded, as are pay-by-play-hour plans): for an active service, a renewal invoice is created automatically before the expiry date (7 days ahead by default, unless the customer switches automatic invoice creation off on the service page) and Micahost emails a notice; customers can also create a renewal invoice early at any time while the service is eligible to renew, and the new term stacks onto the current expiry so no paid days are lost. Micahost never charges the wallet or bank automatically for a renewal invoice — an invoice is paid only when the customer pays it from wallet balance or by VietQR (pay-by-play-hour plans deduct from the wallet under section 6). Renewing an expired service starts the new term at payment time and restores a service suspended for non-payment, not one suspended for another reason (if the game monthly quota is full when payment lands, the amount paid is credited to the wallet and the customer joins the waitlist). Monthly Web/VPS plans follow the same invoice/grace timing but have no .micasnap/7-day termination window below; renewing while suspended for non-payment restores the service, with data kept intact while suspended.",
          "Email and notices: account/service events (invoice created, payment, provisioning ready, renewal/suspension/termination, violations, tickets, session ending soon, waitlist/registered interest) are reported by bilingual Vietnamese–English transactional email to the account email only; Micahost has no notification-preferences page to turn off individual types, pick the email language, or add extra recipients, sends no Discord/Telegram/SMS/push alerts, and sends no marketing/newsletter email. Failed provisioning, crashes, backups, a full disk, new sign-ins, and system-wide incidents/maintenance have no dedicated email; state/reasons show in the account/panel. Sending depends on configured SMTP — if it is missing or failing, email is not sent and not retried automatically (only waitlist/registered-interest notices recorded as mock/pending are retried on a later run while the hold/interest is still live), and Micahost makes no SPF/DKIM/DMARC or inbox-placement commitment; customers check account/panel state rather than relying on email alone.",
          "Still unpaid after expiry (24-hour grace by default): the game/code service is suspended with data kept intact and Micahost emails a suspension notice. The customer has 7 days from the expiry date by default to renew and restore it or export a .micasnap file (where the panel/node supports .micasnap; the panel says so if it does not yet) before the service is terminated; if the suspension grace is longer than this window, the window runs from the suspension. After that mark Micahost makes no data-recovery promise. Services terminated for violations (section 3) are not covered by this export window.",
          "Data retention and deletion after termination: when a game/code service is terminated (the 7-day window above ends, or termination for a violation under section 3), the container is stopped, the IP address/subdomain is released, managed backups can no longer be downloaded and are deleted on a scheduled cleanup run, and the container and files on the node are also deleted on a scheduled cleanup run after termination (retried on later runs if the node is unreachable); Micahost does not promise data recovery after termination — export a .micasnap file or download your backup/world beforehand. Play sessions: after a session ends the world is kept for a 24-hour wake grace plus 7 more retention days, then the container and world are deleted. There is no self-serve account-deletion or full account-data export button yet, and Micahost has not published a ticket-based account-deletion process or timeframe (log retention details are in Privacy Policy section 3).",
          "File access, databases and extra ports (game servers): files are managed through the panel file manager (browse, edit, upload, rename and delete files and folders), with each file uploaded at most 64 MB (at most 30 files and 256 MB/10 minutes) and the file editor opening files up to 1 MB; on some nodes file management needs the server running (wake/start a sleeping or stopped server first — the panel says so); Micahost does not provide an FTP/SFTP login for game servers yet (the SFTP section in the panel is for VPS/hosting with SSH). Game plans do not include a MySQL database; plugin data stored as files/SQLite inside the server folder is the customer's files like any other file. The main port and public egg-declared extra ports are published and shown in the panel; admin ports in the egg (RCON/telnet/txAdmin…) are not published; a port beyond the egg cannot be opened by the customer in the panel — send a support request and rely on a beyond-egg extra port only once Micahost has confirmed it.",
          "Version, server type and game switching (game servers): the version and server type/loader are set from the plan configuration, egg or community recipe when the service is provisioned. The panel does not yet offer self-serve version changes, server-type/loader changes, clean reinstalls or switching a running service to a different game; Micahost does not commit to making those changes for a running service, and the customer should rely on such a change only once Micahost has confirmed it in advance. Plugins, mods and modpacks in the panel are filtered to the provisioned version/loader; the customer checks the compatibility of the plugins/mods/world they need before buying. Downgrading Minecraft for a world already opened on a newer version may make the world fail to load or damage its data.",
          "Player slots, vCPU and RAM (game servers): Micahost does not sell player slots separately and does not set a per-plan slot cap; the maximum player count is set by the game/server configuration, some games have their own built-in limit, each game page names its shipped default, and the panel has no startup-variable editor. Having no per-plan slot cap is not a promise of a smooth player count or of TPS: performance depends on the plan CPU, RAM and disk, plugins/mods, view/simulation distance settings and activity in the world. The vCPU figure on a plan is the container CPU quota ceiling, not a dedicated or pinned physical core, and Micahost does not publish the CPU model/clock per plan unless the plan page states it. The RAM figure on a plan is the total container limit, includes no extra swap and is not Java heap alone; exceeding the RAM limit can get the server stopped by the system. Preset names and player-size guidance are only guidance for choosing a plan.",
          "Disk capacity (game servers and code/tool services): the disk figure on a plan is a fixed per-plan capacity cap, not unlimited; the world, server files, plugins/mods and logs in the server folder all count toward that cap. Managed backups have their own separate quota and do not count toward the server disk. When the disk is full, the server may be unable to save the world or new files, and file writes/uploads through the panel file manager are refused past the cap. Micahost does not publish the drive type (NVMe/SSD) or read/write speed per plan unless the plan page states it, and does not promise a specific disk speed.",
          "Bandwidth and traffic (game servers and code/tool services): game plans are not sold with a per-plan traffic cap and Micahost does not charge per-GB traffic overage, but bandwidth is not unlimited — servers share the node connection, the infrastructure provider can set an outbound traffic quota for the whole node and throttle the node past that quota, and every server on the node can then get slower. Micahost does not publish a port speed per plan unless the plan page states it and does not promise a specific network speed. Using a service for file distribution, proxy/VPN, port scanning, spam or attacks is handled under section 3. Code/bot plans have per-plan egress caps (Free 2 Mbps and 10 GB/month; paid plans 5–50 Mbps and 50–600 GB/month): the panel shows usage, a warning appears from 80% of the cap, and past 100% the egress speed is throttled to 1 Mbps until the next period when node rate shaping is enabled, otherwise the container may be stopped to protect the node.",
          "IP address and port (game servers): a server uses the node shared IP/host with an assigned main port, shown as host:port in the panel; this is not a dedicated IP and not the game default port (for example Minecraft Java is not 25565 by default, and Bedrock is not 19132 by default). Micahost does not currently sell a dedicated-IP or default-port add-on for game servers and the customer cannot choose the port number. The address stays the same across restarts, sleep/wake and in-place plan upgrades; if the container has to be recreated or the server moves node, the host/port can change and the panel shows the new address — the customer updates the address shared with players, unless using the free subdomain above (when the game-domain and DNS feature is on, its records sync to the new address; Minecraft Java joins with no port via SRV, other games including Bedrock still enter name plus port). Micahost does not promise a dedicated IPv6 address for game servers. Hourly sessions use the address assigned to that session.",
          "Game updates and maintenance (game servers): a server is installed once at provisioning at the version set by the plan, egg or recipe; Micahost does not automatically update the game version, and restarting does not reinstall or upgrade it. When the publisher ships a new release (for example the monthly Rust force wipe, or a client auto-updating past the server), the old server may become unjoinable until it is updated; the panel has no self-serve game-update function yet, so back up first, send a support request, and only rely on an update once Micahost has confirmed it. Plugins, mods and modpacks installed through the panel have an update check and one-click update in the panel (restart the server to apply); plugin/mod/world compatibility after an update is the customer's to check. Micahost has no fixed maintenance window and does not promise a specific number of notice hours for panel/node work, and there is no scheduled restart cycle for game servers; maintenance announced in advance does not count as downtime under the SLA page. If a running server crashes or the node restarts, the server starts again by itself; a sleeping, stopped, session-ended, suspended or expired server does not wake for this, and repeated crash loops may be kept stopped."
        ]
      },
      {
        "title": "5. Play sessions and session bundles",
        "paragraphs": [
          "A play session rents a server for one session (3 or 5 hours) with a split-bill link. The host pays their share and the server starts; friends and guests paying adds play hours for the whole group. If a session is cancelled before it starts, payments are refunded to each payer wallet; guest payments are held by Micahost in a separate refund hold (escrow), never in the host wallet, and refunded to the guest via support; credited overpayments/duplicate payments become extra play time and are not refunded."
        ],
        "bullets": [
          "When the session ends the server stops but the world is kept; extend within 24 hours to wake it and continue the same world.",
          "Session bundles (5/10/20 sessions) have an expiry stated at purchase. Unused sessions can be refunded to the wallet before expiry; after expiry the remainder loses its value.",
          "Played sessions are not refunded; a partially used bundle refunds only the unused part at the per-session price paid."
        ]
      },
      {
        "title": "6. Pay-by-play hours and auto-sleep",
        "paragraphs": [
          "Pay-by-play plans bill only while the server is awake, in 15-minute blocks (or 1-minute blocks if the owner chooses, rounded up per minute), deducted from the Micahost wallet. Each wake bills a minimum of 15 minutes (one 15-minute block, or fifteen 1-minute blocks). Play-hour charges plus the world-keeping fee in a rolling 30 days do not exceed the cap stated on the plan; past the plan cap metering stops and play continues. An owner-set budget cap is different: reaching it puts the server to sleep and blocks waking until the owner raises the cap or rolling 30-day spend falls below it. The server auto-sleeps when empty, by the mechanism stated on the game card."
        ],
        "bullets": [
          "While the server sleeps, the world-keeping fee uses the monthly rate stated on the plan but is charged daily: each started asleep day costs 1/30 of the monthly rate, rounded up, except a final partial day of at most 1 hour on waking is not charged, so short naps cost no disk fee. It is waived for days charged after awake hours in the rolling 30 days reach the level stated on the plan; days already charged before reaching the waiver are not refunded.",
          "The server owner keeps enough wallet balance for play hours; a public wake link bills play hours to the owner wallet under the owner's cap setting in the panel."
        ]
      },
      {
        "title": "7. Code/bot plans",
        "paragraphs": [
          "Code/bot plans run in a container with per-plan CPU, RAM, disk, egress bandwidth and process caps; there is no root access. The panel has no form yet for customers to declare tokens/secret environment variables themselves; secret values stored on the system side are masked in the UI and are not written to logs or backups, and customers must not send tokens over chat, email or a ticket. Only the data/ folder in the workspace is backed up; files you write outside data/ — including files containing tokens — are not in backups, so keep your own copy. Past a cap the process is limited; abuse (coin mining, spam, attacks) is handled under section 3.",
          "Code/bot files are managed through the panel file manager only (no FTP/SFTP login yet, each file uploaded at most 64 MB, at most 30 files and 256 MB/10 minutes; the file editor opens files up to 1 MB); on some nodes file management needs the server running. A code plan does not include MySQL. Bots/cron open no inbound port and apps/workers open exactly 1 HTTP port; an extra port cannot be opened in the panel — send a support request and rely on an extra port only once Micahost has confirmed it."
        ]
      },
      {
        "title": "8. Micahost wallet",
        "paragraphs": [
          "Wallet balance pays for Micahost services (invoices, play sessions, play hours). Top-up promotions, when offered, are credited as balance and stated before top-up; a top-up bonus applies only on the channel and threshold shown in the wallet (currently VietQR top-ups reaching the threshold), scratch-card top-ups credit part of face value with no VietQR bonus on top, and a friend's split-bill payment earns no top-up bonus. Wallet balance cannot be withdrawn as cash, except for refunds under the refund policy, and cannot be transferred or gifted to another account; it only pays for services on that same account."
        ]
      }
    ]
  },
  "privacy": {
    "title": "Privacy Policy — Micahost",
    "description": "How Micahost collects, stores, and protects customer data.",
    "eyebrow": "Privacy",
    "heading": "Privacy Policy",
    "updated": "Last updated: December 2026",
    "lead": "We keep data collection minimal and protect billing and account records by default. No analytics or advertising cookies, so there is no cookie consent banner — the cookie table is in section 5.",
    "sections": [
      {
        "title": "1. Data We Collect",
        "paragraphs": [
          "We collect the information needed to provision services, verify payments, and provide support: email address, display name, order/invoice records, wallet ledger, SSH public keys you upload, login history (IP address, browser/device, time), the support tickets you send, bank account details you provide in a ticket when requesting a bank refund, the display names and payments of session guests paying through a split-bill link, transaction data payment gateways report back (transfer memo/description, receiving account number, reference codes; for PayPal, payer details in the capture data), and device/browser measurement data in the client/admin area after you sign in (screen/viewport size, page path, IP address, browser, linked to your account) to check the interface on real devices — details in section 5.",
          "Children's data and age: registration does not ask for a date of birth or age, so Micahost does not know which accounts belong to minors.",
          "Micahost has no separate process for children's data, parent/guardian consent, or parent requests about a child's data beyond the ticket/email route at /faq/#faq-q34. Do not send a child's identity documents, passwords or OTP codes in a ticket unless asked."
        ]
      },
      {
        "title": "2. Security & Encryption",
        "paragraphs": [
          "Passwords are hashed one-way with Argon2id (Micahost does not store the original password); login sessions use HTTP-only cookies lasting at most 7 days, and sign-in history (IP address, browser/device, time) is kept for customers to view on the account page — Micahost does not send new-sign-in email alerts and does not yet offer per-account authenticator-app two-factor authentication (TOTP). The panel has no self-declare form for tokens/secret variables yet; secret values stored on the system side are masked in the UI and not written to logs or backups; only the data/ folder in the workspace is backed up, files outside data/ are not. Infrastructure keys are encrypted at rest, stay server-side, and are not sent to the browser."
        ]
      },
      {
        "id": "retention",
        "navLabel": "Retention & deletion",
        "title": "3. Retention, deletion and data export",
        "paragraphs": [
          "Monthly game/code service data: while suspended for non-payment the data stays intact; you have 7 days from the expiry date by default to renew and restore it or export a .micasnap file (if the panel/node supports it), after which the service is terminated — the container is stopped, the IP address/subdomain is released, managed backups can no longer be downloaded and are deleted on a scheduled cleanup run, the container and files on the node are also deleted on a scheduled cleanup run after termination (retried on later runs if the node is unreachable), and Micahost does not promise data recovery.",
          "Termination for a violation, or after a confirmed cancellation request, has no such export window and the container/files are likewise deleted on the cleanup run after termination.",
          "Play sessions: after a session ends the world is kept for a 24-hour wake grace plus 7 more retention days, then the container and world are deleted.",
          "Web/VPS has no such 7-day termination window; data stays intact while suspended for non-payment and Micahost has not published an automatic deletion date for Web/VPS data.",
          "Export paths today are .micasnap export, backup downloads, and file downloads through the panel file manager while the service is still accessible; there is no full account-data export button and no self-serve account-deletion button yet, and Micahost has not published a ticket-based account-deletion process or timeframe.",
          "Operational logs are pruned automatically: login history and email logs after 180 days, admin audit logs after 730 days, and device/browser measurement data after 90 days. Raw payment-gateway webhook data (including sender/payer details gateways report back) is scrubbed after 180 days, keeping only the transaction ledger row; invoices, the wallet ledger and ticket contents have no published automatic deletion date."
        ]
      },
      {
        "id": "sharing",
        "navLabel": "Third parties & DPA",
        "title": "4. Third-Party Sharing",
        "paragraphs": [
          "Micahost does not sell customer data. Micahost has not published a subprocessor list naming each provider with its purpose, data types and processing location, has no template DPA to sign, and makes no advance-notice commitment when a provider is added or replaced — see /faq/#faq-q29. To ask which parties apply to your service, open a ticket at /customer/support/new/?department=Technical&subject=%5BData%5D%20 (the link pre-fills the Technical department and the [Data] tag; name the related service, and do not paste passwords or tokens).",
          "Categories of party that may receive data, depending on what is enabled and what you choose — not every one applies to every account:"
        ],
        "bullets": [
          "Node infrastructure: the infrastructure provider of the node in the region shown on your plan — your server, world, files and configuration run and are stored on that machine; when a VPS is created, your SSH public key and hostname are sent to the infrastructure panel.",
          "Payments: the configured payment gateway when you choose that method — the scratch-card gateway receives the card serial and PIN plus carrier and denomination to redeem the card (Micahost stores only a hash and the last 4 characters), PayPal and the NOWPayments crypto gateway receive the amount, invoice reference and the product/service name on the invoice, while for VietQR/SePay the bank and SePay report the transaction back to Micahost with the transfer memo you wrote (Micahost does not send your account data to SePay).",
          "Email: the SMTP provider receives your recipient email address plus the subject and content of emails Micahost sends you (including invoice numbers, service names and password-reset/verification links when present).",
          "Bot protection: Cloudflare Turnstile when bot protection is on — your browser connects directly to Cloudflare, so they see your IP address and browser information, and Micahost sends the check token with your IP address for verification.",
          "Subdomain: when you use a Micahost subdomain, the DNS record is created through Cloudflare DNS (the record pointing at your server address and port, with the service id in the record comment).",
          "External sign-in: Discord or Google when you choose to sign in with their account (Micahost only requests your verified email and display name, and they handle the sign-in under their own policy).",
          "Plugins/mods and recipes: Modrinth when you search, install or check updates for plugins/mods through the panel (search terms, game version/loader and project ids are sent from Micahost's server — your browser never calls Modrinth's CDN directly), PaperMC's Hangar when checking updates for plugins installed from the legacy source or installing a published recipe that still pins Hangar, and the file host of a public HTTPS URL if a recipe uses a URL source.",
          "Server software downloads: game-publisher servers, CDNs and container registries when the node downloads server software (for example Paper, Purpur, Fabric/Forge, Factorio, Steam) or container images (they see the node's IP address and the software, version or image downloaded).",
          "Web hosting: the DirectAdmin panel when you use web hosting (your email, domain and the hosting account's initial password).",
          "Wake notifications: Discord when Micahost enables the auto-sleep wake notification webhook (the server name and wake source are sent to a Discord channel Micahost configures — this is Micahost's operational webhook, customers cannot configure webhooks themselves).",
          "Website proxy: if Micahost places the website behind Cloudflare's proxy, website traffic also passes through Cloudflare.",
          "Offsite backups: backups (an archive of the data/ folder) are copied to a destination outside the panel disk only if Micahost configures offsite backups; that destination is not publicly named today."
        ]
      },
      {
        "id": "cookies",
        "navLabel": "Cookies & measurement",
        "title": "5. Cookies, browser storage and measurement",
        "paragraphs": [
          "Micahost runs no analytics or advertising cookies, no Google Analytics, ad pixels or third-party tracking scripts, so there is no cookie consent banner. The cookies that exist only keep you signed in, remember the language and panel style you chose, and protect sign-in through an external provider. If analytics or advertising is ever added, Micahost will ask for consent before turning it on."
        ],
        "table": {
          "head": ["Cookie name", "What it is for", "Lifetime"],
          "rows": [
            ["__Host-micahost_session", "Keeps you signed in (HttpOnly, SameSite=Lax, Secure on https; named micahost_session on plain-http internal runs)", "Up to 7 days"],
            ["micahost_lang", "The language you chose: Vietnamese or English (SameSite=Lax)", "1 year"],
            ["micahost_ui_mode", "The panel style you chose (SameSite=Lax)", "1 year"],
            ["__Host-micahost_oauth_state, __Host-micahost_oauth_next", "Anti-forgery check and return page when signing in through an external provider (HttpOnly, SameSite=Lax, Secure on https; named micahost_oauth_state/micahost_oauth_next on plain-http internal runs)", "10 minutes"]
          ]
        },
        "bullets": [
          "Storage on your device (localStorage): order choices, wallet top-up amount, egg recipe and session choices are remembered for 30 days, scoped per account; interface preferences (masked email, collapsed sidebar, seen badges, menu groups) and the split-bill guest key stay until you clear site data. These values stay on your device and are not used for ad tracking.",
          "Per-tab storage (sessionStorage): the username/email you just typed on the sign-in form (your password is never stored), scroll position and the plugin/mod update-check timestamp; closing the tab clears them.",
          "Fonts are served from Micahost's own server; plugin/mod artwork from Modrinth is proxied through Micahost, so your browser never calls Modrinth's CDN directly; payment QR codes are generated server-side.",
          "External exceptions: when bot protection is on, the sign-in/register/forgot-password pages load the Cloudflare Turnstile script; when you choose sign-in through an external provider (such as Discord/Google) or pay via PayPal, you are sent to their pages and they set their own cookies under their own policies.",
          "Device measurement: only in the client/admin area after sign-in, Micahost records screen/viewport size, pixel density, touch points, orientation, page path with numeric ids and token-like segments removed, IP address, browser and your account, kept for 90 days to check the interface on real devices. This data is not sent to third parties and not used for advertising; there is no separate off switch yet — blocking it with your browser or a tracker blocker leaves the panel fully usable.",
          "Deleting cookies: signing out deletes the session cookie and clears the sign-in name remembered in that tab; blocking the session cookie means you cannot sign in. Deleting micahost_lang or micahost_ui_mode returns the interface to the Vietnamese and panel-style defaults."
        ]
      }
    ]
  },
  "refund": {
    "title": "Refund Policy — Micahost",
    "description": "Micahost 72-hour first-order refund and 7-day service-fault refund policy.",
    "eyebrow": "Billing Policy",
    "heading": "Refund Policy",
    "updated": "Last updated: December 2026",
    "lead": "First order: request a refund within 72 hours, no questions asked. Faults on Micahost side: request within 7 days.",
    "sections": [
      {
        "title": "1. First-order 72-hour refund + service faults (7 days)",
        "paragraphs": [
          "First order: request within 72 hours of payment, no questions asked, for a refund to the Micahost wallet of the full amount paid minus any used part (played sessions are not refunded; a partially used session bundle refunds only the unused part at the per-session price paid). For faults on Micahost side, customers may request within 7 days of payment, refunded to the Micahost wallet or a bank account:"
        ],
        "bullets": [
          "Service cannot be provisioned or delivered within the promised window.",
          "Delivered specifications do not match the ordered plan and cannot be resolved.",
          "Duplicate or overpaid bank transfer due to user entry mistake (only the excess amount is refunded, not the whole invoice)."
        ]
      },
      {
        "title": "2. Non-Refundable Cases",
        "paragraphs": [
          "Outside section 1 and section 5 of the Terms (unused session-bundle part refunded before the bundle expires; a session cancelled before it starts refunds amounts paid), refunds are not issued when changing your mind after successful delivery, or for a service suspended or terminated, or an account locked, for Terms of Service violations — violation cases are not refunded even inside the 72-hour first-order window (appeals follow Terms section 3). Wallet top-ups are not withdrawable as cash; the first-order refund is credited to the Micahost wallet."
        ]
      },
      {
        "title": "3. Processing Time",
        "paragraphs": [
          "How to request: sign in, open a ticket at /customer/support/new/ and include the invoice number of the order. The 72-hour window and the 7-day window run from that invoice payment time; a ticket sent inside the window counts even if processing finishes after it. Session bundles have no invoice: refund the unused part directly at /customer/sessions/ before the bundle expires, no ticket needed. Wallet refunds are processed after the ticket is confirmed; the refunded invoice period is revoked and the refunded order service stops if no paid time remains — download any data or world you want to keep before sending the ticket. Bank transfer refunds (service-fault cases in section 1): include the receiving bank account in the ticket; Micahost transfers within 1-3 business days from ticket confirmation."
        ]
      },
      {
        "title": "4. Bank or PayPal disputes (chargebacks)",
        "paragraphs": [
          "A dispute (chargeback) is when you ask your bank or PayPal to review a transaction and take the money back. Before opening one, open a Billing ticket at /customer/support/new/?department=Billing&subject=%5BDispute%5D%20 so Micahost can reconcile it first; cases under section 1 are refunded under this policy, without waiting for the bank/PayPal to decide the case.",
          "If you have already opened a dispute, still send the same ticket, adding the case ID, the date opened, and any response deadline your bank/PayPal gave you.",
          "Micahost does not have a separate chargeback policy yet: no published dispute fee, processing time, or fixed consequence. The system does not lock accounts, stop services, or deduct wallet balance automatically just because a dispute exists — PayPal dispute/refund/reversal events are only recorded in the admin reconciliation queue for manual review. Per-method detail is at /faq/#faq-q33."
        ],
        "bullets": [
          "Include in the ticket: the invoice number, amount, payment date, payment method, and why you believe it is wrong.",
          "Do not paste passwords, one-time codes, scratch-card PINs, or full card numbers into a ticket."
        ]
      }
    ]
  },
  "sla": {
    "title": "Service level target (SLA) — Micahost",
    "description": "Micahost 99.5%/month uptime target and wallet-balance compensation tiers.",
    "eyebrow": "SLA",
    "heading": "Service level target (SLA)",
    "updated": "Last updated: December 2026",
    "lead": "99.5%/month uptime target, compensated in wallet balance when missed. Micahost has no real operating data yet; compensation applies from the official sales launch.",
    "sections": [
      {
        "title": "1. 99.5% monthly uptime target",
        "paragraphs": [
          "Micahost targets 99.5% monthly network and server availability for active services. This is an operating target, not yet a measured figure: Micahost does not monitor uptime in real time (see the status page).",
          "The status page shows current configuration (plans open for sale, nodes enabled/paused in config) plus a warning when a node agent did not respond at the latest internal check, with no measured uptime percentage, incident history, or subscription for incident/maintenance notices; Micahost publishes no automated per-service or per-region uptime measurement and promises no fixed advance maintenance notice. Compensation under section 2 is reviewed manually by ticket against Micahost's operating logs, not credited automatically from a public uptime measurement."
        ]
      },
      {
        "title": "2. Wallet-balance compensation for unplanned downtime",
        "paragraphs": [
          "If unplanned downtime exceeds the monthly target, you can open a ticket at /customer/support/new/ within 30 days after the affected month, naming the service and month, for compensation credited to your wallet balance. Micahost checks its own operating logs; compensation is credited after the ticket is confirmed:"
        ],
        "bullets": [
          "99.0% - 99.49% uptime: 10% of the affected monthly service fee, credited to the wallet.",
          "98.0% - 98.99% uptime: 25% of the affected monthly service fee, credited to the wallet.",
          "Below 98.0% uptime: 50% of the affected monthly service fee, credited to the wallet.",
          "Basis: monthly plans use the monthly plan value; pay-by-play uses play-hour plus world-keeping charges deducted in the last 30 days (at most the plan cap); sessions use the affected session amount; the free plan has no monetary compensation."
        ]
      },
      {
        "title": "3. Exclusions",
        "paragraphs": [
          "Maintenance announced in advance, customer software misconfigurations, OS crashes inside a VPS, or force majeure upstream outages are excluded from downtime. Third-party attacks are not automatically excluded: interruption caused by an attack (including while the infrastructure provider filters or blocks traffic to mitigate it) still counts as downtime, except any part that is a force majeure upstream outage as above."
        ]
      }
    ]
  },
  "contact": {
    "title": "Contact & Support — Micahost",
    "description": "Contact Micahost billing and technical support.",
    "eyebrow": "Support",
    "heading": "Contact Micahost",
    "updated": "Support hours: 08:30-22:30 (GMT+7). Tickets are answered during support hours.",
    "lead": "Need help choosing a plan or checking a payment? Reach us via ticket or direct email.",
    "sections": [
      {
        "title": "1. Support ticket",
        "paragraphs": [
          "Micahost has no knowledge base, per-game step-by-step guides, tutorial videos or public Discord/forum community for questions yet; self-serve lookup today is /faq/ and /services/#guide. Signed-in customers can open a support ticket in the client area and select the related service; for invoice checks, include the invoice number in the ticket body.",
          "Reporting a security vulnerability: Micahost has no dedicated security@ mailbox, no /.well-known/security.txt file and no bug bounty program yet. Open a ticket at /customer/support/new/?department=Technical&subject=%5BSecurity%5D%20 (the link pre-fills the Technical department and the [Security] tag; add a short area after it), details in the ticket body (or use the support email below if one is shown), with the affected path, steps to reproduce on your own account and the impact you saw; do not paste passwords, tokens or other customers' data, and do not publish details before Micahost confirms a fix. There is no separate security department or team yet, so any support staff with ticket access can read the report; a locked account cannot open a ticket. Full reporting guidance is at /faq/#faq-q27.",
          "Accessibility barriers: Micahost has no separate accessibility statement yet, does not claim to meet WCAG, and has no dedicated accessibility mailbox. If a keyboard, screen reader or other assistive technology does not work on some page, open a ticket at /customer/support/new/?department=Technical&subject=%5BAccessibility%5D%20 (the link pre-fills the Technical department and the [Accessibility] tag; add the blocked page after it) or use the support email below if one is shown, with the blocked page, your device/browser, the assistive technology you use, what you tried and what you cannot do; do not paste passwords or tokens; details at /faq/#faq-q28.",
          "Third parties, subprocessors and DPA: Micahost has no public subprocessor list naming each provider, no template DPA to sign, and no dedicated legal mailbox or team yet. To ask which parties apply to your service, open a ticket at /customer/support/new/?department=Technical&subject=%5BData%5D%20 (the link pre-fills the Technical department and the [Data] tag; add the service or a short question after it) or use the support email below if one is shown, with your service/plan and region, what you need (which parties apply, a named list, or a DPA) and the kind of data you plan to put on the server; do not paste passwords, tokens or other customers' data; details at /faq/#faq-q29.",
          "Payment disputes (chargebacks): before opening a dispute with your bank or PayPal, send a Billing ticket at /customer/support/new/?department=Billing&subject=%5BDispute%5D%20 (the link pre-fills the [Dispute] tag; include the invoice number, amount, date, and payment method). If you have already opened a dispute, still send a ticket with the case ID. Micahost does not lock accounts or deduct wallet balance automatically just because a dispute exists; detail is at /faq/#faq-q33.",
          "Age and parents: Micahost does not publish a minimum age, does not check age, and does not collect parent/guardian consent at registration or payment. The account holder is responsible for everything done with their account.",
          "A parent or guardian who wants a child's service stopped, account locked, or a refund considered should send a Billing ticket at /customer/support/new/?department=Billing&subject=%5BAge%5D%20 (the link pre-fills the [Age] tag; signing in with that account is required — include the account email/username, invoice number, amount, date, payment method and exactly what you are asking for). If you cannot sign in, use a support email below only if one is shown. Do not send passwords, OTP codes, PINs or identity documents unless asked. Micahost has not published a parent-request account closure/deletion process; details at /faq/#faq-q34.",
          "Copyright and DMCA: Micahost has not registered a DMCA designated agent with the U.S. Copyright Office and has no dedicated copyright mailbox, takedown form, counter-notice form, or promised removal time yet.",
          "If content on a customer server infringes your rights, report it through an Other-department ticket at /customer/support/new/?department=Other&subject=%5BCopyright%5D%20 (the link pre-fills the [Copyright] tag; a Micahost account is required) or the support email in the section below if one is currently shown.",
          "In the [Copyright] ticket, include the work, proof of rights, the exact location of the reported material (link, host:port/subdomain, world/plugin/modpack/file name), when you saw it, and contact details; do not send passwords or tokens. Reports are reviewed manually during support hours with no separate response time yet; details are at /faq/#faq-q35."
        ],
        "bullets": [
          "/customer/support/new/",
          "/status/"
        ]
      },
      {
        "title": "2. Direct Channels",
        "paragraphs": [
          "For pre-sales questions, billing verification, or urgent incidents:"
        ],
        "bullets": [
          "Support Email: {email}",
          "Support hours: 08:30-22:30 (GMT+7), daily."
        ]
      }
    ]
  }
} as const;
