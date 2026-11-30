'use strict';

/**
 * Payment instructions list (وسائل وتعليمات الدفع tab).
 *
 * One row per instruction line, ordered by sort_order. The dashboard edits the
 * whole ordered list and saves it in one call (PUT /admin/payment-instructions),
 * so rows are replaced transactionally rather than individually patched.
 *
 * Seeded with the copy the dashboard previously shipped as frontend-static
 * defaults, so the live behaviour after wiring is unchanged.
 */

var info = {
    revision: 40,
    name: 'payment-instructions',
    created: '2026-11-30T00:00:00.000Z',
    comment: 'add payment_instructions table with default seed',
};

var migrationCommands = [
    {
        fn: 'rawQuery',
        params: [
            `CREATE TABLE IF NOT EXISTS "payment_instructions" (
                "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                "text" VARCHAR(200) NOT NULL,
                "sort_order" INTEGER NOT NULL,
                "createdat" TIMESTAMPTZ NOT NULL DEFAULT now(),
                "updatedat" TIMESTAMPTZ NOT NULL DEFAULT now()
            )`,
        ],
    },
    {
        fn: 'rawQuery',
        params: [
            'CREATE INDEX IF NOT EXISTS "idx_payment_instructions_sort" ON "payment_instructions" ("sort_order")',
        ],
    },
    // ----- Seed: the dashboard's previous static default copy -----
    {
        fn: 'rawQuery',
        params: [
            `INSERT INTO "payment_instructions" ("text", "sort_order")
             SELECT v."text", v."sort_order"
             FROM (VALUES
                ('التحويل عبر إحدى وسائل الدفع المتاحة.', 0),
                ('الاحتفاظ بصورة رسالة أو إيصال الدفع.', 1),
                ('رفع صورة إثبات الدفع داخل التطبيق.', 2),
                ('إرسال الطلب للمراجعة.', 3),
                ('انتظار اعتماد عملية الدفع.', 4),
                ('رفع إيصال الدفع', 5),
                ('انتظار رسالة التفعيل.', 6)
             ) AS v("text", "sort_order")
             WHERE NOT EXISTS (SELECT 1 FROM "payment_instructions")`,
        ],
    },
];

module.exports = {
    pos: 0,
    migrationCommands,
    up: function (queryInterface) {
        var index = this.pos;
        return new Promise(function (resolve, reject) {
            function next() {
                if (index < migrationCommands.length) {
                    const command = migrationCommands[index];
                    console.log('[# ' + index + '] execute: ' + command.fn);
                    index += 1;
                    queryInterface[command.fn].apply(queryInterface, command.params).then(next, reject);
                } else {
                    resolve();
                }
            }
            next();
        });
    },
    down: function (queryInterface) {
        return queryInterface.rawQuery('DROP TABLE IF EXISTS "payment_instructions" CASCADE');
    },
    info: info,
};
