import { NextRequest, NextResponse } from "next/server";
import { maintenanceBlock } from "@/lib/maintenance";
import { warungApi } from "@/lib/api";
import { bayarGg, QRIS_GATEWAY_MAX_AMOUNT } from "@/lib/bayarGg";
import { paymentBridge } from "@/lib/paymentBridge";
import { prisma } from "@/lib/prisma";
import { auth } from "@/auth";
import { getMarkupPercent, isBankTransferEnabled, isQrisGatewayEnabled, isQrisBridgeEnabled } from "@/lib/settings";
import { fulfillOrder } from "@/lib/fulfillOrder";
import { REF_COOKIE, debitWallet, resolveReferrer } from "@/lib/referral";
import { rateLimit, tooManyRequests } from "@/lib/rateLimit";
import { openUnpaidOrder, withStockLock } from "@/lib/stock";
import { parseGatewayTime } from "@/lib/stockRules";

const OUT_OF_STOCK = () => NextResponse.json({ success: false, message: "Stok tidak mencukupi." }, { status: 400 });

export async function POST(req: NextRequest) {
  try {
    const blocked = await maintenanceBlock();
    if (blocked) return blocked;

    const session = await auth();
    const email = session?.user?.email;
    if (!email) {
      return NextResponse.json({ success: false, message: "Login diperlukan." }, { status: 401 });
    }

    const userId: string | undefined =
      (session?.user as { id?: string })?.id ??
      (await prisma.user.findUnique({ where: { email }, select: { id: true } }))?.id;

    if (!userId) {
      return NextResponse.json({ success: false, message: "User tidak ditemukan." }, { status: 404 });
    }

    // Each order may create a supplier order and a payment invoice; cap bursts per account.
    const limited = await rateLimit(`order:user:${userId}`, 10, 600);
    if (!limited.ok) return tooManyRequests(limited.retryAfter);

    const body = await req.json();
    const { variantId, productId, paymentRef, paymentNote, paymentMethod = "BANK_TRANSFER", emailInvite } = body;

    if (!["BANK_TRANSFER", "QRIS_GATEWAY", "QRIS_BRIDGE", "BALANCE", "REFERRAL_BALANCE"].includes(paymentMethod)) {
      return NextResponse.json({ success: false, message: "Metode pembayaran tidak valid." }, { status: 400 });
    }

    if (paymentMethod === "BANK_TRANSFER" && !(await isBankTransferEnabled())) {
      return NextResponse.json({ success: false, message: "Transfer bank manual sedang tidak tersedia." }, { status: 400 });
    }

    if (paymentMethod === "QRIS_GATEWAY" && !(await isQrisGatewayEnabled())) {
      return NextResponse.json({ success: false, message: "QRIS (Bayar.gg) sedang tidak tersedia." }, { status: 400 });
    }

    if (paymentMethod === "QRIS_BRIDGE" && !(await isQrisBridgeEnabled())) {
      return NextResponse.json({ success: false, message: "QRIS Instan sedang tidak tersedia." }, { status: 400 });
    }

    const quantity = Number(body.quantity ?? 1);

    if (!variantId || typeof variantId !== "string") {
      return NextResponse.json({ success: false, message: "variantId wajib diisi." }, { status: 400 });
    }

    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
      return NextResponse.json({ success: false, message: "Jumlah harus antara 1–100." }, { status: 400 });
    }

    if (paymentRef && typeof paymentRef === "string" && paymentRef.length > 100) {
      return NextResponse.json({ success: false, message: "Referensi transfer terlalu panjang." }, { status: 400 });
    }

    if (paymentNote && typeof paymentNote === "string" && paymentNote.length > 500) {
      return NextResponse.json({ success: false, message: "Catatan terlalu panjang (maks 500 karakter)." }, { status: 400 });
    }

    // Fetch product to get cost price + info
    const products = await warungApi.getProducts();
    if (!products.success) {
      return NextResponse.json({ success: false, message: "Gagal mengambil data produk." }, { status: 500 });
    }

    let foundProduct: { name: string } | null = null;
    let foundVariant: { id: string; name: string; price: number; duration: string; type: string; stock: number } | null = null;

    for (const p of products.data) {
      const v = p.variants.find((v) => v.id === variantId);
      if (v) {
        foundProduct = p;
        foundVariant = v;
        break;
      }
    }

    if (!foundProduct || !foundVariant) {
      return NextResponse.json({ success: false, message: "Varian tidak ditemukan." }, { status: 404 });
    }

    if (foundVariant.stock < quantity) {
      return NextResponse.json({ success: false, message: `Stok tidak mencukupi. Tersedia: ${foundVariant.stock}.` }, { status: 400 });
    }

    if (foundVariant.type === "Invite") {
      if (!emailInvite || typeof emailInvite !== "string" || !/^\S+@\S+\.\S+$/.test(emailInvite)) {
        return NextResponse.json({ success: false, message: "Email invite wajib diisi dengan format valid untuk produk tipe Invite." }, { status: 400 });
      }
    }

    const costPrice = foundVariant.price;
    const markupPct = await getMarkupPercent();
    const sellPrice = Math.ceil(costPrice * (1 + markupPct / 100));
    const totalSellPrice = sellPrice * quantity;

    if (paymentMethod === "QRIS_GATEWAY" && totalSellPrice > QRIS_GATEWAY_MAX_AMOUNT) {
      return NextResponse.json(
        { success: false, message: `QRIS otomatis maksimal Rp${QRIS_GATEWAY_MAX_AMOUNT.toLocaleString("id-ID")}. Gunakan transfer bank untuk nominal ini.` },
        { status: 400 }
      );
    }

    // Generate unique payment code 1-999 so admin can identify manual bank transfers by exact amount
    const uniqueCode = paymentMethod === "BANK_TRANSFER" ? Math.floor(Math.random() * 999) + 1 : 0;

    const orderData = {
      userId,
      variantId,
      productName: foundProduct.name,
      variantName: foundVariant.name,
      duration: foundVariant.duration,
      type: foundVariant.type,
      sellPrice: totalSellPrice,
      costPrice: costPrice * quantity,
      quantity,
      uniqueCode,
      paymentRef: paymentRef?.trim() || null,
      paymentNote: paymentNote?.trim() || null,
      emailInvite: emailInvite?.trim() || null,
      paymentMethod,
      referrerId: await resolveReferrer(req.cookies.get(REF_COOKIE)?.value, userId),
    };

    if (paymentMethod === "BALANCE" || paymentMethod === "REFERRAL_BALANCE") {
      const wallet = paymentMethod === "BALANCE" ? "MAIN" : "REFERRAL";
      // Debit, order and ledger entry commit together, so a failure can't leave
      // the balance debited without an order.
      const order = await withStockLock(variantId, foundVariant.stock, quantity, async (tx) => {
        const balanceAfter = await debitWallet(tx, userId, wallet, totalSellPrice);
        if (balanceAfter === null) return null;

        const created = await tx.order.create({ data: { ...orderData, status: "PAID" } });
        await tx.balanceTransaction.create({
          data: {
            userId,
            wallet,
            type: "PURCHASE",
            amount: -totalSellPrice,
            balanceAfter,
            orderId: created.id,
          },
        });
        return created;
      });

      if (order === "OUT_OF_STOCK") return OUT_OF_STOCK();
      if (!order) {
        const label = wallet === "MAIN" ? "Saldo" : "Saldo referensi";
        return NextResponse.json({ success: false, message: `${label} tidak mencukupi.` }, { status: 400 });
      }

      await fulfillOrder(order.id);
      return NextResponse.json({ success: true, data: { order_id: order.id, unique_code: order.uniqueCode } });
    }

    const locked = await withStockLock(variantId, foundVariant.stock, quantity, async (tx) => {
      // Stops one account from locking stock with a pile of unpaid checkouts.
      const open = await openUnpaidOrder(tx, userId, variantId);
      if (open) return { duplicateOf: open.id };
      return tx.order.create({ data: { ...orderData, status: "PENDING_PAYMENT" } });
    });
    if (locked === "OUT_OF_STOCK") return OUT_OF_STOCK();
    if ("duplicateOf" in locked) {
      return NextResponse.json(
        {
          success: false,
          message: "Kamu masih punya pesanan produk ini yang menunggu pembayaran. Selesaikan pembayarannya atau tunggu sampai kedaluwarsa (maks. 1 jam).",
          data: { order_id: locked.duplicateOf },
        },
        { status: 409 }
      );
    }
    const order = locked;

    if (paymentMethod === "QRIS_GATEWAY") {
      const appUrl = process.env.APP_URL || new URL(req.url).origin;
      const gatewayResult = await bayarGg.createPayment({
        amount: totalSellPrice,
        payment_url: "https://www.bayar.gg/pay",
        payment_method: "qris",
        use_qris_converter: true,
        description: `${foundProduct.name} - ${foundVariant.name}`,
        customer_name: session.user?.name ?? undefined,
        customer_email: email,
        redirect_url: `${appUrl}/order/${order.id}`,
      });

      if (!gatewayResult.success) {
        await prisma.order.update({ where: { id: order.id }, data: { status: "FAILED" } });
        return NextResponse.json({ success: false, message: `Gagal membuat pembayaran QRIS: ${gatewayResult.error}` }, { status: 502 });
      }

      await prisma.order.update({
        where: { id: order.id },
        data: {
          gatewayInvoiceId: gatewayResult.data.invoice_id,
          gatewayQrString: gatewayResult.data.qris_string ?? null,
          gatewayStatus: gatewayResult.data.status,
          gatewayExpiresAt: parseGatewayTime(gatewayResult.data.expires_at),
        },
      });
    }

    let bridgePaymentUrl: string | undefined;

    if (paymentMethod === "QRIS_BRIDGE") {
      const appUrl = process.env.APP_URL || new URL(req.url).origin;
      const bridgeResult = await paymentBridge.createPayment({
        order_id: order.id,
        amount: totalSellPrice,
        expires_in_hours: 1,
        success_return_url: `${appUrl}/payment/success`,
        cancel_return_url: `${appUrl}/payment/cancel`,
        metadata: { user_id: userId },
      });

      if (!bridgeResult.success) {
        await prisma.order.update({ where: { id: order.id }, data: { status: "FAILED" } });
        return NextResponse.json(
          { success: false, message: `Gagal membuat pembayaran QRIS Bridge: ${bridgeResult.error}` },
          { status: 502 }
        );
      }

      await prisma.order.update({
        where: { id: order.id },
        data: {
          bridgeRef: bridgeResult.data.ref,
          bridgePaymentUrl: bridgeResult.data.payment_url,
          bridgeStatus: bridgeResult.data.status,
          bridgeExpiresAt: new Date(bridgeResult.data.expires_at),
        },
      });

      bridgePaymentUrl = bridgeResult.data.payment_url;
    }

    return NextResponse.json({
      success: true,
      data: { order_id: order.id, unique_code: order.uniqueCode, payment_url: bridgePaymentUrl },
    });
  } catch (err) {
    return NextResponse.json({ success: false, message: String(err) }, { status: 500 });
  }
}
