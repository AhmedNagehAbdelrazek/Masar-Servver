import { Model, DataTypes, Optional } from 'sequelize';
import sequelize from '../config/database';

export interface PaymentInstructionAttributes {
  id: string;
  text: string;
  sortOrder: number;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface PaymentInstructionCreationAttributes extends Optional<PaymentInstructionAttributes, 'id' | 'createdAt' | 'updatedAt'> {}

export class PaymentInstruction extends Model<PaymentInstructionAttributes, PaymentInstructionCreationAttributes> implements PaymentInstructionAttributes {
  declare id: string;
  declare text: string;
  declare sortOrder: number;
  declare readonly createdAt?: Date;
  declare readonly updatedAt?: Date;
}

// Ordered list of payment instructions shown on the dashboard's
// "وسائل وتعليمات الدفع" tab and (via GET /payment-methods) to drivers.
// The admin PUT replaces the whole list in one call, so order is explicit.
PaymentInstruction.init(
  {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
    },
    text: {
      type: DataTypes.STRING(200),
      allowNull: false,
      validate: {
        notEmpty: { msg: 'text must not be empty' },
      },
    },
    sortOrder: {
      type: DataTypes.INTEGER,
      allowNull: false,
    },
  },
  {
    sequelize,
    modelName: 'PaymentInstruction',
    tableName: 'payment_instructions',
    underscored: true,
    timestamps: true,
  }
);

export default PaymentInstruction;
module.exports = PaymentInstruction;
Object.assign(module.exports, { default: PaymentInstruction });
