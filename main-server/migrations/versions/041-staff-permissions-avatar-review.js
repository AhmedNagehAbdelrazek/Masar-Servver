'use strict';

var Sequelize = require('sequelize');

/**
 * Actions summary:
 *
 * addColumn "permissions" to table "users"
 * addColumn "pending_avatar_url" to table "users"
 * addColumn "avatar_status" to table "users"
 * addColumn "avatar_rejection_reason" to table "users"
 *
 * Dashboard staff (managers): `permissions` stores the per-manager permission
 * matrix as a JSONB array of { resource, actions: [] } rows consumed by the
 * permission guard (support/moderator roles; role admin always bypasses).
 *
 * Driver avatar review: uploading a new avatar now goes through an admin
 * approval step like the identity documents. The uploaded URL is held in
 * `pending_avatar_url` with `avatar_status` = pending; the admin approval
 * promotes it into `avatar_url`, a rejection records `avatar_rejection_reason`.
 **/

var info = {
    "revision": 41,
    "name": "staff-permissions-avatar-review",
    "created": "2026-12-19T00:00:00.000Z",
    "comment": "users.permissions JSONB + driver avatar review columns"
};

var migrationCommands = [
    {
        fn: "addColumn",
        params: [
            "users",
            "permissions",
            {
                "type": Sequelize.JSONB,
                "field": "permissions",
                "allowNull": false,
                "defaultValue": []
            }
        ]
    },
    {
        fn: "addColumn",
        params: [
            "users",
            "pending_avatar_url",
            {
                "type": Sequelize.TEXT,
                "field": "pending_avatar_url",
                "allowNull": true
            }
        ]
    },
    {
        fn: "addColumn",
        params: [
            "users",
            "avatar_status",
            {
                "type": Sequelize.ENUM('none', 'pending', 'approved', 'rejected'),
                "field": "avatar_status",
                "allowNull": false,
                "defaultValue": "none"
            }
        ]
    },
    {
        fn: "addColumn",
        params: [
            "users",
            "avatar_rejection_reason",
            {
                "type": Sequelize.TEXT,
                "field": "avatar_rejection_reason",
                "allowNull": true
            }
        ]
    }
];

module.exports = {
    pos: 0,
    migrationCommands,
    up: function (queryInterface, Sequelize) {
        var index = this.pos;
        return new Promise(function (resolve, reject) {
            function next() {
                if (index < migrationCommands.length) {
                    let command = migrationCommands[index];
                    console.log("[#" + index + "] execute: " + command.fn);
                    index++;
                    queryInterface[command.fn].apply(queryInterface, command.params).then(next, reject);
                }
                else
                    resolve();
            }
            next();
        });
    },
    down: function (queryInterface) {
        return queryInterface.removeColumn("users", "avatar_rejection_reason")
            .then(() => queryInterface.removeColumn("users", "avatar_status"))
            .then(() => queryInterface.removeColumn("users", "pending_avatar_url"))
            .then(() => queryInterface.removeColumn("users", "permissions"));
    },
    info: info
};
