// Controller del catalogo de productos (pestaña Catálogo del panel).
// La IA lee esta misma tabla para responder precios y stock, asi que lo que
// se guarda aqui sale vivo en las conversaciones de WhatsApp.

const productModel = require('../models/product.model');
const { getPagination } = require('../utils/pagination');

function cleanText(v, max) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s.length ? s.slice(0, max) : null;
}

// La miniatura se guarda como data URL comprimida (o como enlace http).
// Se limita el tamano para no reventar la fila ni la respuesta del API.
const MAX_IMAGE_CHARS = 1500000;

function parseImage(v) {
  if (v === undefined) return { ok: true, value: undefined };
  if (v === null) return { ok: true, value: null };
  const s = String(v).trim();
  if (!s) return { ok: true, value: null };
  if (s.length > MAX_IMAGE_CHARS) {
    return { ok: false, error: 'La imagen es demasiado grande. Usa una foto mas liviana.' };
  }
  const dataUrl = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(s);
  const enlace = /^https?:\/\/\S+$/i.test(s);
  if (!dataUrl && !enlace) {
    return { ok: false, error: 'La imagen debe ser un archivo de imagen o un enlace valido' };
  }
  return { ok: true, value: s };
}

async function list(req, res, next) {
  try {
    const { limit, offset } = getPagination(req, { defaultLimit: 10, maxLimit: 50 });
    const search = String(req.query.search || '').trim().slice(0, 120);
    const { items, total } = await productModel.listPaginated({ limit, offset, search });
    const totalPages = Math.max(1, Math.ceil(total / limit));
    res.json({
      items,
      total,
      limit,
      offset,
      page: Math.floor(offset / limit) + 1,
      pageSize: limit,
      totalPages,
    });
  } catch (err) {
    next(err);
  }
}

// Catalogo completo, solo para exportar a Excel (no se usa en la tabla).
async function listAll(req, res, next) {
  try {
    res.json(await productModel.list());
  } catch (err) {
    next(err);
  }
}

// Total real del catalogo, sin importar la busqueda activa.
async function count(req, res, next) {
  try {
    res.json({ total: await productModel.countAll() });
  } catch (err) {
    next(err);
  }
}

// Borrado masivo: restringido al administrador y limitado a la tabla products.
async function removeAll(req, res, next) {
  try {
    if (!req.user || req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Solo el administrador puede vaciar el catalogo' });
    }
    const deleted = await productModel.removeAll();
    res.json({ ok: true, deleted });
  } catch (err) {
    next(err);
  }
}

async function create(req, res, next) {
  try {
    const name = cleanText(req.body.name, 150);
    if (!name) return res.status(400).json({ error: 'El nombre del producto es obligatorio' });
    const image = parseImage(req.body.image_url);
    if (!image.ok) return res.status(400).json({ error: image.error });
    const item = await productModel.create({
      name,
      code: cleanText(req.body.code, 50),
      price: cleanText(req.body.price, 50),
      cost: cleanText(req.body.cost, 50),
      box_price: cleanText(req.body.box_price, 50),
      units_per_box: cleanText(req.body.units_per_box, 50),
      unit_measure: cleanText(req.body.unit_measure, 50),
      producto: cleanText(req.body.producto, 150),
      image_url: image.value || null,
      description: cleanText(req.body.description, 2000),
      stock: cleanText(req.body.stock, 50),
      active: req.body.active === undefined ? true : req.body.active === true,
    });
    res.status(201).json(item);
  } catch (err) {
    next(err);
  }
}

async function update(req, res, next) {
  try {
    const existing = await productModel.getById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Producto no encontrado' });
    const fields = {};
    if (req.body.name !== undefined) {
      const name = cleanText(req.body.name, 150);
      if (!name) return res.status(400).json({ error: 'El nombre no puede quedar vacio' });
      fields.name = name;
    }
    if (req.body.price !== undefined) fields.price = cleanText(req.body.price, 50);
    if (req.body.cost !== undefined) fields.cost = cleanText(req.body.cost, 50);
    if (req.body.code !== undefined) fields.code = cleanText(req.body.code, 50);
    if (req.body.box_price !== undefined) fields.box_price = cleanText(req.body.box_price, 50);
    if (req.body.units_per_box !== undefined) fields.units_per_box = cleanText(req.body.units_per_box, 50);
    if (req.body.unit_measure !== undefined) fields.unit_measure = cleanText(req.body.unit_measure, 50);
    if (req.body.producto !== undefined) fields.producto = cleanText(req.body.producto, 150);
    if (req.body.image_url !== undefined) {
      const image = parseImage(req.body.image_url);
      if (!image.ok) return res.status(400).json({ error: image.error });
      fields.image_url = image.value;
    }
    if (req.body.description !== undefined) fields.description = cleanText(req.body.description, 2000);
    if (req.body.stock !== undefined) fields.stock = cleanText(req.body.stock, 50);
    if (req.body.active !== undefined) fields.active = req.body.active === true;
    const item = await productModel.update(req.params.id, fields);
    res.json(item);
  } catch (err) {
    next(err);
  }
}

async function remove(req, res, next) {
  try {
    const ok = await productModel.remove(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Producto no encontrado' });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
}

module.exports = { list, listAll, count, create, update, remove, removeAll };
