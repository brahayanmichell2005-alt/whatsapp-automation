// Controller del catalogo de productos (pestaña Catálogo del panel).
// La IA lee esta misma tabla para responder precios y stock, asi que lo que
// se guarda aqui sale vivo en las conversaciones de WhatsApp.

const productModel = require('../models/product.model');
const logger = require('../utils/logger');
const { getPagination } = require('../utils/pagination');

// Limite de productos por lote de importacion (el panel envia lotes de 50).
const IMPORT_MAX_ITEMS = 100;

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

// Misma sanitizacion que create/update, reutilizable por la importacion.
// Devuelve { ok, fields } o { ok: false, error }.
function productFieldsFromBody(body, { requireName = false } = {}) {
  const data = body && typeof body === 'object' ? body : {};
  const fields = {};

  if (requireName || data.name !== undefined) {
    const name = cleanText(data.name, 150);
    if (!name) {
      return {
        ok: false,
        error: requireName ? 'El nombre del producto es obligatorio' : 'El nombre no puede quedar vacio',
      };
    }
    fields.name = name;
  }

  const textFields = [
    ['code', 50],
    ['price', 50],
    ['cost', 50],
    ['box_price', 50],
    ['units_per_box', 50],
    ['unit_measure', 50],
    ['producto', 150],
    ['description', 2000],
    ['stock', 50],
  ];
  for (const [key, max] of textFields) {
    if (data[key] !== undefined) fields[key] = cleanText(data[key], max);
  }
  if (data.image_url !== undefined) {
    const image = parseImage(data.image_url);
    if (!image.ok) return { ok: false, error: image.error };
    fields.image_url = image.value;
  }
  if (data.active !== undefined) fields.active = data.active === true;
  return { ok: true, fields };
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

// Importacion por lotes: { items: [{ id?, ...campos, line? }] } (hasta 100).
// Con id actualiza el producto existente; sin id lo crea. Cada fila se procesa
// por separado y el reporte indica creados/actualizados/omitidos/errores.
async function importMany(req, res, next) {
  try {
    const items = req.body && req.body.items;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Envia una lista de productos en "items"' });
    }
    if (items.length > IMPORT_MAX_ITEMS) {
      return res.status(400).json({ error: `Maximo ${IMPORT_MAX_ITEMS} productos por lote` });
    }

    const report = { created: 0, updated: 0, skipped: 0, errors: [] };

    for (let index = 0; index < items.length; index += 1) {
      const raw = items[index];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        report.errors.push({ index, line: null, error: 'Producto invalido' });
        continue;
      }
      const lineNumber = Number(raw.line);
      const line = raw.line !== undefined && raw.line !== null && raw.line !== '' && Number.isFinite(lineNumber)
        ? lineNumber
        : null;
      const hasId = raw.id !== undefined && raw.id !== null && raw.id !== '';

      if (hasId) {
        const id = Number(raw.id);
        if (!Number.isInteger(id) || id <= 0) {
          report.errors.push({ index, line, id: raw.id, error: 'Id de producto invalido' });
          continue;
        }
        const parsed = productFieldsFromBody(raw, { requireName: false });
        if (!parsed.ok) {
          report.errors.push({ index, line, id, error: parsed.error });
          continue;
        }
        if (!Object.keys(parsed.fields).length) {
          report.skipped += 1;
          continue;
        }
        try {
          const updated = await productModel.update(id, parsed.fields);
          if (!updated) {
            report.errors.push({ index, line, id, error: 'Producto no encontrado' });
          } else {
            report.updated += 1;
          }
        } catch (err) {
          logger.error(
            { err: err && err.message ? err.message : String(err), productId: id },
            'Fallo actualizando producto durante la importacion'
          );
          report.errors.push({ index, line, id, error: 'No se pudo guardar el producto' });
        }
        continue;
      }

      const parsed = productFieldsFromBody(raw, { requireName: true });
      if (!parsed.ok) {
        report.errors.push({ index, line, error: parsed.error });
        continue;
      }
      try {
        await productModel.create(parsed.fields);
        report.created += 1;
      } catch (err) {
        logger.error(
          { err: err && err.message ? err.message : String(err) },
          'Fallo creando producto durante la importacion'
        );
        report.errors.push({ index, line, error: 'No se pudo guardar el producto' });
      }
    }

    res.json(report);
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

module.exports = { list, listAll, count, create, update, importMany, remove, removeAll };
