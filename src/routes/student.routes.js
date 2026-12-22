const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const { Users, Students, Fees, Attendance } = require('../data/dbStore');
const { protect, authorize } = require('../middleware/auth');
const { buildCampusCondition, normalizeCampus, isSameCampus } = require('../utils/campus');

// @route   GET /api/students
router.get('/', protect, authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const { campus, course, year, search } = req.query;
    let query = {};

    // Apply strict campus condition (Regular admin is locked to token campus; Superadmin can filter or see all)
    const campusCondition = buildCampusCondition(req.user, campus);
    Object.assign(query, campusCondition);

    if (course && course !== 'All') query.course = course;
    if (year && year !== 'All') query.year = year;

    let students = await Students.find(query);

    if (search) {
      const q = search.toLowerCase();
      students = students.filter(s =>
        (s.name && s.name.toLowerCase().includes(q)) ||
        (s.id && s.id.toLowerCase().includes(q)) ||
        (s.phone && s.phone.includes(q))
      );
    }

    // Preserve natural numeric/alphanumeric Student ID order (1, 2, ..., 184)
    students.sort((a, b) =>
      String(a.id || '').localeCompare(String(b.id || ''), undefined, { numeric: true, sensitivity: 'base' })
    );

    res.json({ success: true, count: students.length, students });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// @route   GET /api/students/:id
router.get('/:id', protect, async (req, res) => {
  try {
    const reqStudentId = req.params.id.trim().toUpperCase();
    if (req.user.role === 'student' && req.user.studentId !== reqStudentId) {
      return res.status(403).json({ success: false, message: 'Forbidden: You can only view your own student record.' });
    }
    const student = await Students.findOne({ id: reqStudentId });
    if (!student) return res.status(404).json({ success: false, message: 'Student not found.' });

    // Enforce campus ownership for regular admin
    if (req.user.role === 'admin') {
      if (!isSameCampus(student.campus, req.user.campus)) {
        return res.status(403).json({ success: false, message: 'Access Denied: Student belongs to another campus.' });
      }
    }

    res.json({ success: true, student });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// @route   POST /api/students/bulk (Batch import from Excel/CSV)
router.post('/bulk', protect, authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const { students: rawStudents } = req.body;
    if (!Array.isArray(rawStudents) || rawStudents.length === 0) {
      return res.status(400).json({ success: false, message: 'Array of students is required.' });
    }

    let createdCount = 0;
    const defaultHashedPass = await bcrypt.hash('pass123', 10);

    const validRows = rawStudents.filter(s => s && s.id && s.name);
    const cleanIds = [...new Set(validRows.map(s => String(s.id).trim().toUpperCase()))];

    // Batch-fetch existing students, users, and fees in 3 queries instead of N*6 sequential queries
    const [existingStudents, existingUsers, existingFees] = await Promise.all([
      Students.find({ id: { $in: cleanIds } }),
      Users.find({ username: { $in: cleanIds } }),
      Fees.find({ studentId: { $in: cleanIds } })
    ]);

    const studentMap = new Map(existingStudents.map(s => [String(s.id).trim().toUpperCase(), s]));
    const userMap = new Map(existingUsers.map(u => [String(u.username).trim().toUpperCase(), u]));
    const feeMap = new Map(existingFees.map(f => [String(f.studentId).trim().toUpperCase(), f]));

    const studentBulkOps = [];
    const userBulkOps = [];
    const feeBulkOps = [];
    const nedbOps = [];
    const passHashCache = new Map();

    for (const s of validRows) {
      const cleanId = String(s.id).trim().toUpperCase();
      const studentPassword = s.pass ? String(s.pass).trim() : 'pass123';

      // Campus enforcement: Regular admins can ONLY import into their assigned campus!
      const assignedCampus = req.user.role === 'superadmin'
        ? (s.campus ? normalizeCampus(s.campus) : '')
        : normalizeCampus(req.user.campus);

      const cleanCourse = s.course !== undefined && String(s.course).trim() !== ''
        ? String(s.course).trim().replace(/\bAP\s+EAPCET\b/gi, 'EAPCET').replace(/\beapset\b/gi, 'EAPCET')
        : '';

      const nowIso = new Date().toISOString();
      const providedFields = {
        id: cleanId,
        name: String(s.name).trim()
      };
      if (assignedCampus) providedFields.campus = assignedCampus;
      if (cleanCourse) providedFields.course = cleanCourse;
      if (s.year !== undefined && String(s.year).trim() !== '') providedFields.year = String(s.year).trim();
      if (s.dob !== undefined && String(s.dob).trim() !== '') providedFields.dob = String(s.dob).trim();
      if (s.gender !== undefined && String(s.gender).trim() !== '') providedFields.gender = String(s.gender).trim();
      if (s.father !== undefined && String(s.father).trim() !== '') providedFields.father = String(s.father).trim();
      if (s.mother !== undefined && String(s.mother).trim() !== '') providedFields.mother = String(s.mother).trim();
      if (s.phone !== undefined && String(s.phone).trim() !== '') providedFields.phone = String(s.phone).trim();
      if (s.school !== undefined && String(s.school).trim() !== '') providedFields.school = String(s.school).trim();
      if (s.transport !== undefined && s.transport !== '') providedFields.transport = Boolean(s.transport);
      if (s.att !== undefined && s.att !== '' && !isNaN(Number(s.att))) providedFields.att = Number(s.att);
      if (s.pass !== undefined && String(s.pass).trim() !== '') providedFields.pass = String(s.pass).trim();
      if (Array.isArray(s.results)) providedFields.results = s.results;

      const existingStudent = studentMap.get(cleanId);
      if (existingStudent && req.user.role === 'admin' && !isSameCampus(existingStudent.campus, req.user.campus)) {
        continue; // skip overwriting other campus student
      }

      if (existingStudent) {
        studentBulkOps.push({
          updateOne: { filter: { id: cleanId }, update: { $set: providedFields } }
        });
        nedbOps.push(() => Students.update({ id: cleanId }, { $set: providedFields }));
      } else {
        const newStudentDoc = {
          id: cleanId,
          name: String(s.name).trim(),
          course: cleanCourse,
          year: providedFields.year || '',
          campus: assignedCampus,
          dob: providedFields.dob || '',
          gender: providedFields.gender || '',
          father: providedFields.father || '',
          mother: providedFields.mother || '',
          phone: providedFields.phone || '',
          school: providedFields.school || '',
          transport: providedFields.transport !== undefined ? providedFields.transport : false,
          att: providedFields.att !== undefined ? providedFields.att : null,
          pass: studentPassword,
          results: Array.isArray(s.results) ? s.results : []
        };
        studentBulkOps.push({
          updateOne: { filter: { id: cleanId }, update: { $setOnInsert: newStudentDoc }, upsert: true }
        });
        nedbOps.push(() => Students.insert(newStudentDoc));
      }

      const displayName = providedFields.name;
      const displayCampus = assignedCampus || (existingStudent && existingStudent.campus) || '';

      // 2. Ensure Login Account (User) exists
      const userDoc = userMap.get(cleanId);
      if (!userDoc) {
        let hashedPassword = defaultHashedPass;
        if (studentPassword !== 'pass123') {
          if (!passHashCache.has(studentPassword)) {
            passHashCache.set(studentPassword, await bcrypt.hash(studentPassword, 10));
          }
          hashedPassword = passHashCache.get(studentPassword);
        }
        const newUserDoc = {
          username: cleanId,
          password: hashedPassword,
          role: 'student',
          name: displayName,
          campus: displayCampus,
          studentId: cleanId,
          createdAt: nowIso
        };
        userBulkOps.push({
          updateOne: { filter: { username: cleanId }, update: { $setOnInsert: newUserDoc }, upsert: true }
        });
        nedbOps.push(() => Users.insert(newUserDoc));
      } else if (s.pass && s.pass !== 'pass123') {
        if (!passHashCache.has(studentPassword)) {
          passHashCache.set(studentPassword, await bcrypt.hash(studentPassword, 10));
        }
        const updatedHashed = passHashCache.get(studentPassword);
        userBulkOps.push({
          updateOne: { filter: { username: cleanId }, update: { $set: { password: updatedHashed } } }
        });
        nedbOps.push(() => Users.update({ username: cleanId }, { $set: { password: updatedHashed } }));
      }

      // 3. Ensure Fee profile exists (use CSV totalFee if provided, otherwise 0)
      const rawCsvFee = s.totalFee ?? s.fee ?? s.total;
      const feeMatch = rawCsvFee !== undefined && rawCsvFee !== null && rawCsvFee !== ''
        ? String(rawCsvFee).replace(/,/g, '').match(/\d+(?:\.\d+)?/)
        : null;
      const parsedCsvFee = feeMatch ? Number(feeMatch[0]) : 0;
      const targetTotalFee = !isNaN(parsedCsvFee) && parsedCsvFee > 0 ? parsedCsvFee : 0;

      const feeDoc = feeMap.get(cleanId);
      if (!feeDoc) {
        const newFeeDoc = {
          studentId: cleanId,
          studentName: displayName,
          course: cleanCourse || (existingStudent && existingStudent.course) || '',
          year: providedFields.year || (existingStudent && existingStudent.year) || '',
          totalFee: targetTotalFee,
          paidAmount: 0,
          dueAmount: targetTotalFee,
          status: 'Pending',
          paymentHistory: []
        };
        feeBulkOps.push({
          updateOne: { filter: { studentId: cleanId }, update: { $setOnInsert: newFeeDoc }, upsert: true }
        });
        nedbOps.push(() => Fees.insert(newFeeDoc));
      } else if (targetTotalFee > 0) {
        const existingPaid = Number(feeDoc.paidAmount ?? feeDoc.paid ?? 0);
        const newDue = Math.max(0, targetTotalFee - existingPaid);
        const newStatus = existingPaid === 0 ? 'Pending' : existingPaid >= targetTotalFee ? 'Paid' : 'Partial';
        const feeUpdateFields = {
          studentName: displayName,
          course: cleanCourse || (existingStudent && existingStudent.course) || '',
          year: providedFields.year || (existingStudent && existingStudent.year) || '',
          totalFee: targetTotalFee,
          dueAmount: newDue,
          status: newStatus
        };
        feeBulkOps.push({
          updateOne: { filter: { studentId: cleanId }, update: { $set: feeUpdateFields } }
        });
        nedbOps.push(() => Fees.update({ studentId: cleanId }, { $set: feeUpdateFields }));
      }

      createdCount++;
    }

    const mongoose = require('mongoose');
    if (mongoose.connection.readyState === 1) {
      const StudentModel = require('../models/Student');
      const UserModel = require('../models/User');
      const FeeModel = require('../models/Fee');
      await Promise.all([
        studentBulkOps.length ? StudentModel.bulkWrite(studentBulkOps, { ordered: false }) : Promise.resolve(),
        userBulkOps.length ? UserModel.bulkWrite(userBulkOps, { ordered: false }) : Promise.resolve(),
        feeBulkOps.length ? FeeModel.bulkWrite(feeBulkOps, { ordered: false }) : Promise.resolve()
      ]);
    } else {
      for (const op of nedbOps) {
        await op();
      }
    }

    res.json({
      success: true,
      count: createdCount,
      message: `Successfully processed ${createdCount} students and created their login credentials.`
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// @route   POST /api/students
router.post('/', protect, authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const { id, name, course, year, campus, dob, gender, father, mother, phone, school, transport, att, pass } = req.body;
    if (!id || !name) return res.status(400).json({ success: false, message: 'Student ID and Name are required.' });

    const cleanId = String(id).trim().toUpperCase();
    const existing = await Students.findOne({ id: cleanId });
    if (existing) return res.status(400).json({ success: false, message: `Student ID '${cleanId}' already exists.` });

    const studentPassword = pass || 'pass123';

    const rawDob = (dob || '').trim();
    let cleanDob = rawDob;
    // Normalize DD/MM/YYYY or DD-MM-YYYY to YYYY-MM-DD
    const dmyMatch = rawDob.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})$/);
    if (dmyMatch) {
      cleanDob = `${dmyMatch[3]}-${String(dmyMatch[2]).padStart(2, '0')}-${String(dmyMatch[1]).padStart(2, '0')}`;
    }

    const cleanCourse = course ? String(course).trim().replace(/\bAP\s+EAPCET\b/gi, 'EAPCET').replace(/\beapset\b/gi, 'EAPCET') : 'BiPC - NEET';

    // Campus enforcement: Regular admins can ONLY create students in their assigned campus!
    const assignedCampus = req.user.role === 'superadmin'
      ? normalizeCampus(campus || 'Day Scholar')
      : normalizeCampus(req.user.campus);

    const newStudent = await Students.insert({
      id: cleanId,
      name: name.trim(),
      course: cleanCourse,
      year: year || '1st Year',
      campus: assignedCampus,
      dob: cleanDob || 'Not Provided',
      gender: gender || 'Not Provided',
      father: father || 'Not Provided',
      mother: mother || 'Not Provided',
      phone: phone || 'Not Provided',
      school: school || 'Not Provided',
      transport: Boolean(transport),
      att: att !== undefined ? Number(att) : 95,
      pass: studentPassword,
      results: [],
      createdAt: new Date().toISOString()
    });

    // Create login account for student
    const existingUser = await Users.findOne({ username: cleanId });
    if (!existingUser) {
      const hashedPassword = await bcrypt.hash(studentPassword, 10);
      await Users.insert({
        username: cleanId,
        password: hashedPassword,
        role: 'student',
        name: name.trim(),
        campus: newStudent.campus,
        studentId: cleanId,
        createdAt: new Date().toISOString()
      });
    }

    // Create fee profile
    const existingFee = await Fees.findOne({ studentId: cleanId });
    if (!existingFee) {
      const reqTotalFee = Number(req.body.totalFee || 0);
      const initTotalFee = !isNaN(reqTotalFee) && reqTotalFee > 0 ? reqTotalFee : 0;
      await Fees.insert({
        studentId: cleanId,
        studentName: name.trim(),
        course: cleanCourse,
        year: year || '1st Year',
        totalFee: initTotalFee,
        paidAmount: 0,
        dueAmount: initTotalFee,
        status: 'Pending',
        paymentHistory: [],
        updatedAt: new Date().toISOString()
      });
    }

    res.status(201).json({ success: true, message: 'Student added successfully.', student: newStudent });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// @route   PUT /api/students/:id
router.put('/:id', protect, authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const studentId = req.params.id.trim().toUpperCase();
    const updateData = { ...req.body };
    delete updateData._id;
    delete updateData.id;

    if (updateData.dob) {
      const rawDob = String(updateData.dob).trim();
      const dmyMatch = rawDob.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})$/);
      if (dmyMatch) {
        updateData.dob = `${dmyMatch[3]}-${String(dmyMatch[2]).padStart(2, '0')}-${String(dmyMatch[1]).padStart(2, '0')}`;
      }
    }

    if (updateData.course) {
      updateData.course = String(updateData.course).trim().replace(/\bAP\s+EAPCET\b/gi, 'EAPCET').replace(/\beapset\b/gi, 'EAPCET');
    }

    const student = await Students.findOne({ id: studentId });
    if (!student) return res.status(404).json({ success: false, message: 'Student not found.' });

    // Enforce campus ownership: regular admin cannot edit students from another campus
    if (req.user.role === 'admin') {
      if (!isSameCampus(student.campus, req.user.campus)) {
        return res.status(403).json({ success: false, message: 'Access Denied: You cannot modify students from another campus.' });
      }
      // Regular admin cannot alter the student's campus
      delete updateData.campus;
    } else if (updateData.campus) {
      updateData.campus = normalizeCampus(updateData.campus);
    }

    await Students.update({ id: studentId }, { $set: updateData });
    const updatedStudent = await Students.findOne({ id: studentId });

    if (updateData.pass) {
      const hashed = await bcrypt.hash(updateData.pass, 10);
      await Users.update({ username: studentId }, { $set: { password: hashed } });
    }

    res.json({ success: true, message: 'Student updated successfully.', student: updatedStudent });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// @route   POST /api/students/bulk-results (Bulk Exam Results Upload)
router.post('/bulk-results', protect, authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const { results: rawResults } = req.body;
    if (!Array.isArray(rawResults) || rawResults.length === 0) {
      return res.status(400).json({ success: false, message: 'Array of results is required.' });
    }

    let savedCount = 0;
    const errors = [];

    for (const r of rawResults) {
      const { studentId, studentName, date, examName, marks } = r;
      if (!studentId || !examName || marks === undefined || marks === null) {
        errors.push({ studentId, reason: 'Missing required fields (studentId, examName, marks).' });
        continue;
      }
      const cleanId = String(studentId).trim().toUpperCase();
      const student = await Students.findOne({ id: cleanId });
      if (!student) {
        errors.push({ studentId: cleanId, reason: 'Student not found.' });
        continue;
      }
      // Validate student name if provided
      if (studentName && student.name && student.name.trim().toLowerCase() !== String(studentName).trim().toLowerCase()) {
        errors.push({ studentId: cleanId, reason: `Name mismatch: expected "${student.name}", got "${studentName}".` });
        continue;
      }
      // Campus enforcement for regular admin
      if (req.user.role === 'admin' && !isSameCampus(student.campus, req.user.campus)) {
        errors.push({ studentId: cleanId, reason: 'Access Denied: Student belongs to another campus.' });
        continue;
      }
      // Validate marks
      const numericMarks = Number(marks);
      if (isNaN(numericMarks)) {
        errors.push({ studentId: cleanId, reason: `Marks "${marks}" is not a valid number.` });
        continue;
      }

      const resultEntry = {
        exam:     String(examName).trim(),
        test:     String(examName).trim(),
        examName: String(examName).trim(),
        marks:    numericMarks,
        score:    numericMarks,
        date:     date || new Date().toISOString().split('T')[0],
        addedAt:  new Date().toISOString()
      };

      const existing = student.results || [];
      const updatedResults = [...existing, resultEntry];
      await Students.update({ id: cleanId }, { $set: { results: updatedResults } });
      savedCount++;
    }

    res.json({
      success: true,
      saved:   savedCount,
      errors:  errors,
      message: `Saved ${savedCount} result(s). ${errors.length} skipped.`
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// @route   POST /api/students/bulk-delete
router.post('/bulk-delete', protect, authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, message: 'Array of student IDs is required.' });
    }

    const cleanIds = [...new Set(ids.map(id => String(id).trim().toUpperCase()).filter(Boolean))];
    if (cleanIds.length === 0) {
      return res.status(400).json({ success: false, message: 'No valid student IDs provided.' });
    }

    // For regular admins, filter to only students belonging to their campus
    let allowedIds = cleanIds;
    if (req.user.role === 'admin') {
      const candidates = await Students.find({ id: { $in: cleanIds } });
      allowedIds = candidates
        .filter(s => isSameCampus(s.campus, req.user.campus))
        .map(s => String(s.id).trim().toUpperCase());
    }

    if (allowedIds.length === 0) {
      return res.status(403).json({ success: false, message: 'No matching students found in your assigned campus.' });
    }

    await Students.remove({ id: { $in: allowedIds } }, { multi: true });
    await Users.remove({ username: { $in: allowedIds } }, { multi: true });
    await Fees.remove({ studentId: { $in: allowedIds } }, { multi: true });
    await Attendance.remove({ studentId: { $in: allowedIds } }, { multi: true });

    res.json({
      success: true,
      deletedCount: allowedIds.length,
      deletedIds: allowedIds,
      message: `${allowedIds.length} student(s) removed.`
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// @route   DELETE /api/students/:id
router.delete('/:id', protect, authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const studentId = req.params.id.trim().toUpperCase();
    const student = await Students.findOne({ id: studentId });
    if (!student) return res.status(404).json({ success: false, message: 'Student not found.' });

    // Enforce campus ownership for regular admin
    if (req.user.role === 'admin') {
      if (!isSameCampus(student.campus, req.user.campus)) {
        return res.status(403).json({ success: false, message: 'Access Denied: You cannot delete students from another campus.' });
      }
    }

    await Students.remove({ id: studentId });
    await Users.remove({ username: studentId });
    await Fees.remove({ studentId: studentId });
    await Attendance.remove({ studentId: studentId });
    res.json({ success: true, message: `Student ${studentId} removed.` });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
