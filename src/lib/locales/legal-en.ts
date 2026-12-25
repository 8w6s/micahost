// Legal/contact page copy (structured sections; parity checked in
// i18n.test.ts). {email} in contact bullets is filled by the page.
export const legalEn = {
  "terms": {
    "title": "Terms of Service — Micahost",
    "description": "Micahost Terms of Service and Acceptable Use Policy.",
    "eyebrow": "Legal",
    "heading": "Terms of Service",
    "updated": "Last updated: December 2026",
    "lead": "Clear rules covering billing, acceptable infrastructure use, and service lifecycle at Micahost.",
    "sections": [
      {
        "title": "1. Account & Order Acceptance",
        "paragraphs": [
          "Customers must provide accurate contact information when registering and keep account credentials secure. Orders take effect once full payment is confirmed."
        ]
      },
      {
        "title": "2. Payment & Expiry",
        "paragraphs": [
          "Payments are processed in VND via VietQR bank transfer (SePay), Account Wallet balance, or supported gateways."
        ],
        "bullets": [
          "Unpaid invoices expire automatically at the due timestamp shown on the invoice.",
          "Pre-order VPS services display an estimated delivery window before payment."
        ]
      },
      {
        "title": "3. Acceptable Use Policy",
        "paragraphs": [
          "Services must not be used for unlawful activities, network attacks, or abuse that degrades shared infrastructure."
        ],
        "bullets": [
          "Strictly prohibited: DDoS/DoS attacks, port scanning, phishing, malware distribution, or unauthorized crypto mining.",
          "Micahost reserves the right to suspend or terminate violating services immediately without refund."
        ]
      },
      {
        "title": "4. Data Responsibility",
        "paragraphs": [
          "Customers are responsible for maintaining off-site backups of critical application data, especially on single-disk or non-RAID VPS plans."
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
    "lead": "We keep data collection minimal and protect billing and account records by default.",
    "sections": [
      {
        "title": "1. Data We Collect",
        "paragraphs": [
          "We collect only the information needed to provision services, verify payments, and send billing or support notices: email address, display name, order/invoice records, and SSH public keys you upload."
        ]
      },
      {
        "title": "2. Security & Encryption",
        "paragraphs": [
          "Passwords are hashed securely, session cookies are HTTP-only, and infrastructure API keys remain strictly on the server."
        ]
      },
      {
        "title": "3. Third-Party Sharing",
        "paragraphs": [
          "Micahost does not sell customer data. Payment references and infrastructure identifiers are shared only with configured payment gateways (e.g., SePay) or hosting nodes strictly to fulfill your order."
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
    "lead": "72-hour no-questions refund on your first order, plus 7-day protection when infrastructure or provisioning falls short.",
    "sections": [
      {
        "title": "1. First-order 72-hour refund + service faults (7 days)",
        "paragraphs": [
          "First order: full refund to the Micahost Wallet within 72 hours of payment, no questions asked (played sessions and partially used session bundles are refunded only for the unused part at the per-session price paid). After that, customers are eligible for a full refund or wallet credit within 7 days of purchase if the issue originates from Micahost:"
        ],
        "bullets": [
          "Service cannot be provisioned or delivered within the promised window.",
          "Delivered specifications do not match the ordered plan and cannot be resolved.",
          "Duplicate or overpaid bank transfer due to user entry mistake (excess amount refunded)."
        ]
      },
      {
        "title": "2. Non-Refundable Cases",
        "paragraphs": [
          "Refunds are not issued when changing your mind after successful delivery, or for services suspended due to Terms of Service violations."
        ]
      },
      {
        "title": "3. Processing Time",
        "paragraphs": [
          "Approved refunds to Micahost Wallet are credited immediately; bank transfer refunds are processed within 1–3 business days after ticket verification."
        ]
      }
    ]
  },
  "sla": {
    "title": "Service Level Agreement (SLA) — Micahost",
    "description": "Micahost 99.5% uptime commitment and service credit tiers.",
    "eyebrow": "SLA",
    "heading": "Service Level Agreement",
    "updated": "Last updated: December 2026",
    "lead": "99.5% monthly availability target backed by clear wallet credit compensation.",
    "sections": [
      {
        "title": "1. 99.5% Monthly Uptime Target",
        "paragraphs": [
          "Micahost targets 99.5% monthly network and compute availability across active Hosting, Cloud VPS, and Game Server nodes."
        ]
      },
      {
        "title": "2. SLA Service Credits",
        "paragraphs": [
          "If verified unscheduled downtime exceeds our monthly threshold, customers may request wallet credit via support ticket:"
        ],
        "bullets": [
          "99.0% – 99.49% uptime: 10% credit of the affected monthly service fee.",
          "98.0% – 98.99% uptime: 25% credit of the affected monthly service fee.",
          "Below 98.0% uptime: 50% credit of the affected monthly service fee."
        ]
      },
      {
        "title": "3. Exclusions",
        "paragraphs": [
          "Scheduled maintenance announced in advance, customer software misconfigurations, OS crashes inside VPS, or force majeure upstream outages are excluded from SLA credit calculations."
        ]
      }
    ]
  },
  "contact": {
    "title": "Contact & Support — Micahost",
    "description": "Contact Micahost billing and technical support.",
    "eyebrow": "Support",
    "heading": "Contact Micahost",
    "updated": "Response target: under 30 minutes during support hours",
    "lead": "Need help choosing a plan or checking a payment? Reach us via ticket or direct email.",
    "sections": [
      {
        "title": "1. Support Ticket (Fastest)",
        "paragraphs": [
          "Signed-in customers can open a priority support ticket directly in the Client Area with service and invoice context attached automatically."
        ],
        "bullets": [
          "Client Area: /customer/support/new/",
          "Service Status: /status/"
        ]
      },
      {
        "title": "2. Direct Channels",
        "paragraphs": [
          "For pre-sales questions, billing verification, or urgent incidents:"
        ],
        "bullets": [
          "Support Email: {email}",
          "Operating Hours: 08:30 – 22:30 (GMT+7), daily."
        ]
      }
    ]
  }
} as const;
