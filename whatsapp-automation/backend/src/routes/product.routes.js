// Rutas del catalogo de productos. Todo requiere sesion del panel.

const express = require('express');
const router = express.Router();
const productController = require('../controllers/product.controller');
const { requireAuth } = require('../middleware/requireAuth');

router.use(requireAuth);
router.get('/', productController.list);
router.get('/all', productController.listAll);
router.get('/count', productController.count);
router.post('/import', productController.importMany);
router.post('/', productController.create);
router.delete('/', productController.removeAll);
router.put('/:id', productController.update);
router.delete('/:id', productController.remove);

module.exports = router;
