'use strict';

var Sequelize = require('sequelize');

/**
 * Actions summary:
 *
 * addColumn "image_id" to table "subscription_plans"
 *
 * Packages (subscription plans) can now carry an image. The column follows the
 * established uploaded-image reference pattern used by
 * driver_subscriptions.screenshot_id: an INTEGER FK into uploaded_images, set
 * by the dashboard after uploading the file via POST /upload.
 **/

var info = {
    "revision": 39,
    "name": "plan-image",
    "created": "2026-11-29T00:00:00.000Z",
    "comment": "subscription_plans.image_id column"
};

var migrationCommands = [
    {
        fn: "addColumn",
        params: [
            "subscription_plans",
            "image_id",
            {
                "type": Sequelize.INTEGER,
                "field": "image_id",
                "allowNull": true,
                "references": {
                    "model": "uploaded_images",
                    "key": "id"
                }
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
        return queryInterface.removeColumn("subscription_plans", "image_id");
    },
    info: info
};
