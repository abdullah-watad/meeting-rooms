# Meeting room booking: setup

The site is plain files (`index.html`, `config.js`) hosted on GitHub Pages. Bookings live in a free Supabase database.

## 1. Supabase project
1. Create a project at supabase.com (region: Frankfurt or Mumbai).
2. SQL Editor → New query → paste all of `supabase-setup.sql` → Run.
   This creates the rooms (Meeting Room, Board Room), the bookings table with the
   no-overlap rule, the admin list (nicka@watadqatar.com) and the access rules.
3. Project Settings → API: copy the **Project URL** and the **anon / publishable key** into `config.js`.
   Never use the `service_role` key in the site.

## 2. Sign-in emails
Supabase's built-in mailer only delivers to the project's own team, so use Brevo (free, 300 emails/day).

1. Brevo → Senders: add and verify one sender (for example a dedicated Gmail).
2. Brevo → SMTP & API → SMTP: create an SMTP key.
3. Supabase → Authentication → Emails → SMTP Settings → enable custom SMTP:
   - Host `smtp-relay.brevo.com`, port `587`
   - Username: the SMTP login Brevo shows (looks like `xxxx@smtp-brevo.com`)
   - Password: the SMTP key
   - Sender email: the verified sender; sender name `Watad Room Booking`
4. Supabase → Authentication → Emails → Templates: in both **Magic Link** and **Confirm signup**, use:
   ```
   <h2>Your room booking sign-in code</h2>
   <p>Enter this code: <b>{{ .Token }}</b></p>
   <p>Or tap: <a href="{{ .ConfirmationURL }}">Sign in to Room Booking</a></p>
   ```
5. Supabase → Authentication → URL Configuration: set **Site URL** to the GitHub Pages address
   (for example `https://<github-user>.github.io/meeting-rooms/`) and add the same address under Redirect URLs.

## 3. GitHub Pages
Repository → Settings → Pages → Source: deploy from branch `main`, folder `/ (root)`.

## Notes
- Only `@watadqatar.com` addresses can see or make bookings (enforced in the database, not just the page).
- Admins (listed in the `admins` table, editable in the site's Admin tab) can move, cancel and make priority bookings.
- Outlook invites: after booking, "Send Outlook invite" opens the person's own Outlook with time, room and invitees filled in.
- Free Supabase projects pause after 7 days with no activity; normal daily use keeps it awake.
- Room QR codes are in the Admin tab and as PNG files once the site address is known.
