const Inventory = require('../models/inventory');
const Cooperative = require('../models/cooperative');
const AuditLog = require('../models/auditLog');
const logger = require('../utils/logger');

const writeInventoryAudit = async (action, actorId, cooperativeId, details) => {
  try {
    await AuditLog.create({
      userId: actorId || null,
      action,
      metadata: { actorId: actorId || null, cooperativeId: cooperativeId || null, ...details },
      timestamp: new Date(),
    });
  } catch (error) {
    logger.warn('Inventory audit write failed', { action, error: error.message });
  }
};

const getInventory = async (cooperativeId) => {
  const allInventory = await Inventory.find({ 
    cooperativeId,
    stock: { $gte: 0 }
  })
  .sort({ createdAt: -1 })
  .populate('created_by', 'name')
  .lean();

  const lowStock = allInventory.filter(item => 
    item.threshold > 0 && item.stock <= item.threshold
  ).sort((a, b) => a.stock - b.stock);

  return {
    inventory: allInventory,
    lowStock: lowStock
  };
};

const createProduct = async (data, adminId) => {
  const { cooperativeId, name, category, stock, price, threshold, unit } = data;
  
  if (!cooperativeId) throw new Error('Cooperative ID required');
  
  const product = new Inventory({
    name: name.trim(),
    category,
    stock: parseInt(stock) || 0,
    price: parseFloat(price) || 0,
    threshold: parseInt(threshold) || 0,
    unit: unit?.trim() || 'unit',
    cooperativeId,
    created_by: adminId,
    updated_by: adminId
  });

  const saved = await product.save();

  await writeInventoryAudit('INVENTORY_PRODUCT_CREATED', adminId, cooperativeId, {
    productId: saved._id,
    name: saved.name,
    category: saved.category,
    stock: saved.stock,
    price: saved.price,
  });

  return saved;
};  

const deductStock = async (productId, quantity, adminId, cooperativeId) => {
  if (!cooperativeId) throw new Error('Cooperative ID required');

  // Cooperative-scoped, atomic conditional decrement.
  const product = await Inventory.findOneAndUpdate(
    {
      _id: productId,
      cooperativeId,
      deleted: { $ne: true },
      stock: { $gte: quantity },
    },
    {
      $inc: { stock: -quantity },
      $set: { updated_by: adminId, updatedAt: new Date() },
    },
    { new: true }
  );

  if (!product) {
    throw new Error('Product not found or insufficient stock');
  }

  logger.info('Stock deducted', {
    productId,
    productName: product.name,
    quantity,
    newStock: product.stock,
    adminId
  });

  await writeInventoryAudit('INVENTORY_STOCK_DEDUCTED', adminId, cooperativeId, {
    productId,
    name: product.name,
    quantity,
    previousStock: product.stock + quantity,
    newStock: product.stock,
  });

  return product;
};

// ✅ NEW: Soft delete - set stock to -1 (deleted flag)
const deleteProduct = async (productId, adminId, cooperativeId) => {
  if (!cooperativeId) throw new Error('Cooperative ID required');

  const product = await Inventory.findOne({
    _id: productId,
    cooperativeId,
    deleted: { $ne: true },
  });
  if (!product) throw new Error('Product not found');

  if (product.stock > 0) {
    throw new Error('Cannot delete product with stock > 0. Deduct stock first.');
  }

  product.stock = -1;
  product.deleted = true;
  product.deletedAt = new Date();
  product.deleted_by = adminId;
  product.updated_by = adminId;
  product.updatedAt = new Date();

  await product.save();

  logger.info('Product soft deleted', {
    productId,
    productName: product.name,
    adminId
  });

  await writeInventoryAudit('INVENTORY_PRODUCT_DELETED', adminId, cooperativeId, {
    productId,
    name: product.name,
  });

  return {
    success: true,
    message: 'Product deleted successfully',
    productId
  };
};

module.exports = { getInventory, createProduct, deductStock, deleteProduct };