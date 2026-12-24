-- The terms and the privacy policy, edited on the admin site and shown in the
-- app and on the website, and who agreed to which version.
--
-- Safe to run before the new server is deployed: nothing existing changes.

create table if not exists public.legal_versions (
  id integer primary key,
  terms text not null,
  privacy text not null,
  terms_updated_at timestamptz not null default now(),
  privacy_updated_at timestamptz not null default now(),
  -- Everyone who agreed to an older version is asked again.
  ask_again boolean not null default false,
  published_by uuid references auth.users (id) on delete set null,
  published_at timestamptz not null default now()
);

create table if not exists public.legal_acceptances (
  user_id uuid not null references auth.users (id) on delete cascade,
  version_id integer not null references public.legal_versions (id),
  accepted_at timestamptz not null default now(),
  primary key (user_id, version_id)
);
create index if not exists idx_legal_acceptances_version on public.legal_acceptances (version_id);

-- Only the server reads and writes these.
alter table public.legal_versions enable row level security;
alter table public.legal_acceptances enable row level security;

insert into public.legal_versions (id, terms, privacy)
values (1, $terms$These terms are an agreement between you and Habra LLC ("we", "us"), which owns and runs InvoMatch. Qmem LLC publishes the app in the app stores for us. They cover the InvoMatch app and the invomatch.app website. You accept them when you create an account, join a store, or use the app.

## Who can use InvoMatch

InvoMatch is made for businesses. To create a store you must be at least 18 and allowed to act for that business. If you join a store as an admin or a worker, the store owner decides what you can see and do.

Keep your login to yourself and give us correct information. Tell us right away if you think someone else has used your account.

## What the app does

InvoMatch reads the invoices you upload, keeps a price history, suggests shelf prices from the margin you set, compares prices between suppliers, and helps you check a delivery against its invoice.

The app uses artificial intelligence from Anthropic to read invoices and pictures, and it can make mistakes. Check items, prices and counts before you rely on them, change a shelf price, pay a supplier or ask for a credit. Those decisions are yours.

## Permission to use AI

InvoMatch may send the invoices and delivery pictures you scan to Anthropic, the AI service that reads them. By agreeing to these terms, you give us permission to do this.

## Free trial

If we offer you a free trial, the app shows how long it lasts and how many scans it includes. Each owner can use one trial. It ends by itself and we do not charge you when it ends. To keep scanning, choose a plan.

## Plans, scans and payment

A paid plan includes a number of scans. It renews every month, and your card is charged the price shown in the app each time, until you cancel. One scan is one invoice read or one photo delivery check. Unused monthly scans do not roll over. Extra scan packs expire on the date shown in the app.

You can cancel any time. The plan then stays active until the end of the month you paid for. We do not give refunds for a month or an extra scan pack you already paid for, unless the law requires it.

Stripe takes the payments. The owner can cancel or change the card from the Plan page in the app. Deleting your account does not cancel a paid plan, so cancel the plan first.

## Your invoices and pictures

Your invoices, pictures and store records belong to you. You allow us to store and process them only so we can provide InvoMatch to your store, keep it safe, and help you when you ask.

Only upload documents and pictures you have the right to use.

## What is not allowed

Do not use InvoMatch to break the law, get into another store's records, get around plan limits, copy or resell the service, or disturb or attack it.

## Closing an account

You can stop using InvoMatch and delete your account at any time in the app, under Account. We may suspend or close an account that breaks these terms, does not pay, or puts the service or other stores at risk. When we can, we will tell you first.

## No guarantees

We work to keep InvoMatch correct and available, but we provide it "as is". As far as the law allows, we do not promise that it will always be available, free of errors, or right for a particular purpose.

## Limits on what we owe

As far as the law allows, we are not responsible for lost profits, lost data, or indirect losses that come from using InvoMatch, and the most we owe you for any claim is what you paid us in the 12 months before it. Some places do not allow these limits, so they may not apply to you.

## Changes to these terms

We may update these terms. The date at the top shows the latest version. If a change matters to how you use InvoMatch, we will tell you in the app or by email before it applies.

## Law and contact

These terms are governed by the laws of the State of Washington, where Habra LLC is registered, and of the United States. Questions: support@invomatch.app.$terms$, $privacy$InvoMatch is owned and run by Habra LLC. Qmem LLC publishes the app in the app stores for us. This policy explains what we collect, why, who can see it, and the choices you have. We do not sell your information, and we do not use it for advertising.

## What we collect

Account: your name, email address, role, and the stores you can open. If you sign in with Google or Apple, they send us your name and email address, and Google also sends your profile picture. Apple lets you hide your real email address.

Store records: store names and addresses, margins, suppliers and their contact details, invoices as pictures or PDFs, the text read from them, delivery pictures and counts, barcodes, price history and supplier credits.

Plan: your plan, scans used, and payment status. Stripe handles your card. We never see or store the full card number.

Phone: if you turn on notifications, a code that lets us send them to your phone, and your time zone so they arrive during the day.

## How we use it

To run InvoMatch for your store: read invoices, show price changes and suggested prices, check deliveries, send the notifications you allow, take payments, answer your questions, and keep the service safe.

## Who in your store can see it

Owners can see every record of their stores. Admins can see the records of the stores they can open. Workers see only the invoices and deliveries they work on. Stores that belong to a different owner cannot see your records.

## What our team can see

Your invoices and deliveries are private to your store. Our admin site does not show their pictures, suppliers, items, prices or totals.

To run the service and help you, our team can see your name, email address, stores, team, plan and scan count. We can also see how much the app is used: when an invoice was scanned or a delivery was checked, by whom, and whether the delivery check matched.

We look at a store's invoices or pictures only to fix a problem, when you ask us for help with them, or if the law requires it.

## Companies that help us run InvoMatch

We share only what each one needs to do its work: Anthropic, an artificial intelligence service, reads the invoices and delivery pictures you scan. You give us permission for this when you agree to our Terms of Service. Supabase stores the records and pictures and handles sign-in. Render and Vercel host our server and websites. Stripe takes payments. Google and Apple handle sign-in and notifications. An email service delivers our messages.

We may also share information if the law requires it, or with a new owner if InvoMatch is sold, who must respect this policy.

## How we protect it

Information is encrypted while it travels between your phone and our servers. Pictures are kept in private storage and open only through links that expire. No system is perfectly safe, so if something happens to your information we will tell you as the law requires.

## How long we keep it

We keep your store's records while the account is open. When an owner deletes the account, we delete the stores with their invoices, suppliers, deliveries and pictures. Backup copies can last a short time longer. When a worker or an admin deletes their login, the records they added stay with the store.

If you delete one invoice, it leaves the app right away. Its picture stays in private storage until the account is deleted, or until you ask us to remove it. Payment records may be kept as long as tax law requires. If a free trial was used, we keep a one-way code made from the owner's email address, so the trial is used once.

## Your choices

You can turn notifications off in the app and change your store's records. You can delete your account in the app, under Account, or ask us at invomatch.app/delete-account. You can check a delivery by barcode, which sends no picture to Anthropic. To stop sending anything to Anthropic, stop scanning. You can also ask us for a copy of your information, or ask us to correct or delete it. We will not treat you differently for asking.

## Children

InvoMatch is for businesses. It is not meant for children under 13, and we do not knowingly collect their information.

## Changes and contact

We may update this policy. The date at the top shows the latest version, and we will tell you in the app or by email about changes that matter. We are based in the United States. Questions or requests: support@invomatch.app.$privacy$)
on conflict (id) do nothing;
