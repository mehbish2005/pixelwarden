import { Navbar } from "@/components/Navbar";
import { Footer } from "@/components/Footer";
import { PartnerPortalClient } from "@/components/PartnerPortalClient";
import { getCurrentUser, getPartnerPortalData } from "@/lib/data";

export default async function PartnersPage() {
  const user = await getCurrentUser();
  const partnerData =
    user && user.is_partner && user.partner_code
      ? {
          partnerCode: user.partner_code,
          ...(await getPartnerPortalData(user.partner_code)),
        }
      : null;

  return (
    <div className="min-h-screen bg-[#F3F3F1] text-[#0A0A0A]">
      <Navbar user={user} theme="dark" />

      <section className="border-b border-[#1F1F1F] bg-[#0A0A0A] text-white">
        <div className="mx-auto max-w-[1140px] px-6 py-16 sm:py-20">
          <div className="max-w-[780px]">
            <p className="text-[13.5px] font-medium text-[#A3A3A3]">
              Creator &amp; consultant partner program
            </p>
            <h1 className="mt-4 font-display text-[38px] font-medium leading-[1.06] tracking-[-0.03em] text-white sm:text-[52px]">
              35% lifetime recurring commission for ecommerce educators and
              tracking consultants.
            </h1>
            <p className="mt-5 text-[15px] leading-[1.68] text-[#A3A3A3]">
              Send viewers or clients to PixelWarden&apos;s free instant
              storefront pixel audit (Shopify, WooCommerce, Magento, BigCommerce
              &amp; headless). Whenever they upgrade to Starter ($49/mo), Agency
              ($99/mo), or Scale ($299/mo), you earn 35% every month they stay
              subscribed.
            </p>
          </div>
        </div>
      </section>

      <main className="mx-auto max-w-[1140px] px-6 py-14">
        <PartnerPortalClient user={user} initialPartner={partnerData} />
      </main>

      <Footer />
    </div>
  );
}
