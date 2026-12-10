/**
 * Operações relacionadas a agendamentos de consultas.
 * Lembretes de consulta (email, WhatsApp, in-app, push) são geridos pelo reminderService.
 */

import { supabase, getAdminClient } from '../config/supabase';
import { SupabaseClient } from '@supabase/supabase-js';
import { withTimeout } from '../utils/withTimeout';
import { formatDate } from '../utils/helpers';
import { HandledError, handleError } from '../utils/errorHandler';
import { logger } from '../utils/logger';
import { notificarAgendamentoPaciente } from './notificacoesService';
import { scheduleAppointmentReminder } from './localNotificationService';
import { enviarLembretesConsulta } from './reminderService';
import NetInfo from '@react-native-community/netinfo';
import { enqueueOfflineAction, registerSyncHandler } from './offlineSyncService';
import { fetchWithCache } from '../utils/cacheService';
import { shouldQueueOffline } from '../utils/networkUtils';

// helper para detectar falta da tabela agendamentos e informar o usuário
function _handleTableMissing(error: any): string | null {
  const msg: string = error?.message || '';
  if (msg.toLowerCase().includes('could not find table')) {
    return 'Tabela de agendamentos não existe. Rode o script de migração.';
  }
  if (msg.toLowerCase().includes('does not exist')) {
    return 'Banco de dados não tem a tabela esperada. Verifique a migração.';
  }
  return null;
}

const shouldRetryWithLegacyStatus = (error: any): boolean => {
  const message = `${error?.message || ''} ${error?.details || ''} ${error?.hint || ''}`.toLowerCase();
  return (
    message.includes('agendamento_pendente_secretaria') ||
    message.includes('solicitado') ||
    message.includes('invalid input value for enum') ||
    (message.includes('status') && message.includes('check constraint')) ||
    (message.includes('status') && message.includes('violates'))
  );
};

const CREATE_APPOINTMENT_STATUS_CANDIDATES = [
  'agendamento_pendente_secretaria',
  'solicitado',
  'pendente',
] as const;

export interface Agendamento {
  id: string;
  patient_id?: string;
  dentist_id?: string;
  secretary_id?: string;
  triagem_id?: string;
  appointment_date?: string;
  appointment_time?: string;
  tipo?: string; // Mantido para compatibilidade com o app (referente ao "symptoms" no sql ou tipo virtual)
  symptoms?: string;
  urgency?: string;
  priority?: string;
  notes?: string;
  reason?: string;
  status?: string;
  created_at?: string;
  updated_at?: string;
  confirmed_at?: string;
  paciente?: Record<string, any>;
  dentista?: Record<string, any>;
  [key: string]: any;
}

export interface ServiceResult<T> {
  success: boolean;
  data?: T;
  error?: string | import('../utils/errorHandler').HandledError;
}

const enrichAgendamentosWithPacientes = async (
  agendaBase: Agendamento[]
): Promise<Agendamento[]> => {
  const pacienteIds = Array.from(
    new Set(agendaBase.map((a) => a.patient_id).filter(Boolean))
  ) as string[];

  let pacientesById: Record<string, any> = {};
  if (pacienteIds.length > 0) {
    try {
      let { data: pacientes = [], error: pacientesError } = await withTimeout(
        supabase
          .from('profiles')
          .select('id, nome, telefone, email')
          .in('id', pacienteIds),
        8000
      );

      if ((pacientesError || !pacientes || pacientes.length === 0)) {
        const admin = getAdminClient();
        if (admin) {
          const adminRes = await withTimeout(
            admin
              .from('profiles')
              .select('id, nome, telefone, email')
              .in('id', pacienteIds),
            8000
          );
          if (!adminRes.error && adminRes.data?.length) {
            pacientes = adminRes.data;
            pacientesError = null;
          }
        }
      }

      if (!pacientesError && pacientes && pacientes.length > 0) {
        pacientesById = Object.fromEntries(pacientes.map((p: any) => [p.id, p]));
      }
    } catch {
      // Fallback: mantém agendamentos mesmo se falhar enriquecimento do perfil
    }
  }

  return agendaBase.map((ag) => ({
    ...ag,
    paciente: ag.paciente || pacientesById[ag.patient_id || ''] || undefined,
  }));
};

export const criarAgendamento = async (
  dados: Omit<Agendamento, 'id' | 'created_at' | 'updated_at'>
): Promise<ServiceResult<Agendamento>> => {
  try {
    // Garantir que agendamentos começam na fila da secretária
    const dataWithStatus = {
      ...dados,
      symptoms: dados.symptoms || dados.tipo,
    };

    const runInsert = async (p: any, statusOverride?: string) => {
      // Remover campos virtuais e garantir campos obrigatórios
      const { tipo, ...dadosLimpos } = p;
      
      const admin = getAdminClient();
      const client = admin || supabase;
      
      const payload = {
        patient_id: dadosLimpos.patient_id,
        appointment_date: dadosLimpos.appointment_date,
        appointment_time: dadosLimpos.appointment_time,
        notes: dadosLimpos.notes || dadosLimpos.observacoes || '',
        symptoms: dadosLimpos.symptoms || tipo || 'Consulta solicitada',
        status: statusOverride || dadosLimpos.status || CREATE_APPOINTMENT_STATUS_CANDIDATES[0],
        priority: dadosLimpos.priority || 'normal',
        urgency: dadosLimpos.urgency || 'normal',
        triagem_id: dadosLimpos.triagem_id || null,
        dentist_id: dadosLimpos.dentist_id || null,
        secretary_id: dadosLimpos.secretary_id || null,
      };

      let res = await client.from('appointments').insert([payload]).select();
      if ((res.error || !res.data || res.data.length === 0) && !admin) {
        const fallbackAdmin = getAdminClient();
        if (fallbackAdmin) {
          res = await fallbackAdmin.from('appointments').insert([payload]).select();
        }
      }
      
      if (res.error) {
        console.error('Erro na inserção de agendamento:', res.error);
      }
      return { data: res.data?.[0], error: res.error };
    };

    let data: any = null;
    let error: any = null;

    for (const status of CREATE_APPOINTMENT_STATUS_CANDIDATES) {
      const result = await runInsert(dataWithStatus, status);
      data = result.data;
      error = result.error;

      if (!error && data) {
        break;
      }

      if (error && !shouldRetryWithLegacyStatus(error)) {
        break;
      }

      logger.warn(`Status ${status} recusado pelo banco; tentando proximo status compativel`, error);
    }

    if (error && !data) {
      if (await shouldQueueOffline(error)) {
        await enqueueOfflineAction('criarAgendamento', { dados });
        return {
          success: true,
          data: { id: 'temp-' + Date.now(), ...dados, status: 'agendamento_pendente_secretaria', isPendingSync: true } as any
        };
      }
      const msg = _handleTableMissing(error) || error.message || 'Erro desconhecido ao salvar no banco';
      return { success: false, error: msg };
    }

    // Invalida cache local de agendamentos
    try {
      const { clearCache } = await import('../utils/cacheService');
      await clearCache();
    } catch (_) {}

    logger.info('Agendamento criado com sucesso', data);
    return { success: true, data: (data || dados) as Agendamento };
  } catch (err: any) {
    console.error('Erro catch em criarAgendamento:', err);
    
    // OFFLINE HANDLING - Enfileira se estiver offline ou erro for de rede
    try {
      if (await shouldQueueOffline(err)) {
        console.log('📡 Offline: Enfileirando criação de agendamento...');
        await enqueueOfflineAction('criarAgendamento', { dados });
        return {
          success: true,
          data: { id: 'temp-' + Date.now(), ...dados, status: 'agendamento_pendente_secretaria', isPendingSync: true } as any
        };
      }
    } catch (netErr) {
      console.warn('Erro ao verificar NetInfo:', netErr);
    }

    const message = err.message || 'Erro inesperado no servidor';
    return { success: false, error: message };
  }
};

// Registrar o handler para sincronização offline
registerSyncHandler('criarAgendamento', async (payload: { dados: any }) => {
  return criarAgendamento(payload.dados);
});

export const buscarAgendaDentista = async (
  dentistaId: string,
  date: Date | string
): Promise<ServiceResult<Agendamento[]>> => {
  return fetchWithCache(`agenda_dentista_${dentistaId}_${date.toString().slice(0,10)}`, async () => {
    try {
      // Garantir uso correto da data recebida
      let start: Date;
      if (typeof date === 'string' && (date as string).length === 10) {
        const [y, m, d] = (date as string).split('-').map(Number);
        start = new Date(y, m - 1, d);
      } else {
        start = new Date(date);
      }
      start.setHours(0, 0, 0, 0);
      const end = new Date(start);
      end.setDate(end.getDate() + 1);

      // ✅ TIMEOUT + LIMIT 200 agendamentos - Buscar agendamentos atribuídos a este dentista
      // Usar datas em formato YYYY-MM-DD para comparação com DATE fields, resolvendo em timezone local
      const pad = (n: number) => String(n).padStart(2, '0');
      const startDate = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`;
      const endDate = `${end.getFullYear()}-${pad(end.getMonth() + 1)}-${pad(end.getDate())}`;
      
      const client = getAdminClient() || supabase;
      const query = client
        .from('appointments')
        .select('*')
        .eq('dentist_id', dentistaId)
        .or(`and(appointment_date.gte.${startDate},appointment_date.lt.${endDate}),and(dentist_suggested_date.gte.${startDate},dentist_suggested_date.lt.${endDate})`)
        .order('appointment_date', { ascending: true })
        .limit(200);
      
      const agendaRes = await withTimeout(query, 12000);

      if (agendaRes.error) {
        // Fallback simples se o filtro OR der erro
        const fallbackQuery = client
          .from('appointments')
          .select('*')
          .eq('dentist_id', dentistaId)
          .gte('appointment_date', startDate)
          .lt('appointment_date', endDate)
          .order('appointment_date', { ascending: true })
          .limit(200);
        const fallbackRes = await withTimeout(fallbackQuery, 12000);
        if (fallbackRes.error) throw fallbackRes.error;
        const agendaBase = (fallbackRes.data || []) as Agendamento[];
        const agendaEnriquecida = await enrichAgendamentosWithPacientes(agendaBase);
        return { success: true, data: agendaEnriquecida };
      }

      const agendaBase = (agendaRes.data || []) as Agendamento[];
      const agendaEnriquecida = await enrichAgendamentosWithPacientes(agendaBase);

      return { success: true, data: agendaEnriquecida };
    } catch (err: any) {
      const mapped = _handleTableMissing(err);
      const message = mapped || err.message || 'Erro desconhecido';
      return { success: false, error: message };
    }
  });
};

/**
 * Busca todos os agendamentos do dentista para o mês inteiro.
 * Permite exibir indicadores/pontos em todos os dias que possuem agendamentos.
 */
export const buscarAgendaDentistaMes = async (
  dentistaId: string,
  ano: number,
  mes: number // 1 a 12
): Promise<ServiceResult<Agendamento[]>> => {
  return fetchWithCache(`agenda_dentista_mes_${dentistaId}_${ano}_${mes}`, async () => {
    try {
      const pad = (n: number) => String(n).padStart(2, '0');
      const startDate = `${ano}-${pad(mes)}-01`;
      const ultimoDia = new Date(ano, mes, 0).getDate();
      const endDate = `${ano}-${pad(mes)}-${pad(ultimoDia)}`;

      const client = getAdminClient() || supabase;
      const { data, error } = await withTimeout(
        client
          .from('appointments')
          .select('*')
          .eq('dentist_id', dentistaId)
          .or(`and(appointment_date.gte.${startDate},appointment_date.lte.${endDate}),and(dentist_suggested_date.gte.${startDate},dentist_suggested_date.lte.${endDate})`)
          .order('appointment_date', { ascending: true }),
        12000
      );

      if (error) {
        // Fallback buscando agendamentos do dentista
        const fallback = await client
          .from('appointments')
          .select('*')
          .eq('dentist_id', dentistaId)
          .order('appointment_date', { ascending: false })
          .limit(500);
        if (fallback.error) throw fallback.error;
        const agendaEnriquecida = await enrichAgendamentosWithPacientes((fallback.data || []) as Agendamento[]);
        return { success: true, data: agendaEnriquecida };
      }

      const agendaEnriquecida = await enrichAgendamentosWithPacientes((data || []) as Agendamento[]);
      return { success: true, data: agendaEnriquecida };
    } catch (err: any) {
      const mapped = _handleTableMissing(err);
      return { success: false, error: mapped || err.message || 'Erro desconhecido' };
    }
  });
};

/**
 * Busca todos os agendamentos de um dentista (sem filtro de data).
 * Usado para relatórios.
 */
export const buscarTodosAgendamentosDentista = async (
  dentistaId: string
): Promise<ServiceResult<Agendamento[]>> => {
  try {
    let agendaRes = await withTimeout(
      supabase
        .from('appointments')
        .select('*')
        .eq('dentist_id', dentistaId)
        .order('appointment_date', { ascending: false }),
      15000
    );

    if (agendaRes.error || !agendaRes.data || agendaRes.data.length === 0) {
      const admin = getAdminClient();
      if (admin) {
        const adminRes = await withTimeout(
          admin
            .from('appointments')
            .select('*')
            .eq('dentist_id', dentistaId)
            .order('appointment_date', { ascending: false }),
          15000
        );
        if (!adminRes.error && (adminRes.data?.length || agendaRes.error)) {
          agendaRes = adminRes;
        }
      }
    }

    if (agendaRes.error) throw agendaRes.error;

    const agendaBase = (agendaRes.data || []) as Agendamento[];
    const agendaEnriquecida = await enrichAgendamentosWithPacientes(agendaBase);

    return { success: true, data: agendaEnriquecida };
  } catch (err: any) {
    const mapped = _handleTableMissing(err);
    const message = mapped || err.message || 'Erro desconhecido';
    return { success: false, error: message };
  }
};

export const buscarAgendamentosDentistaPorPeriodo = async (
  dentistaId: string,
  dataInicio: Date,
  dataFim: Date
): Promise<ServiceResult<Agendamento[]>> => {
  try {
    // Usar datas em formato YYYY-MM-DD para comparação com DATE fields via timezone local
    const pad = (n: number) => String(n).padStart(2, '0');
    const getLocalYYYYMMDD = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    
    const startDate = getLocalYYYYMMDD(dataInicio);
    const endDate = getLocalYYYYMMDD(dataFim);
    
    const { data, error } = await withTimeout(supabase
      .from('appointments')
      .select('*')
      .eq('dentist_id', dentistaId)
      .gte('appointment_date', startDate)
      .lt('appointment_date', endDate)
      .order('appointment_date', { ascending: false }), 10000);

    if (error) throw error;

    const agendaEnriquecida = await enrichAgendamentosWithPacientes(
      (data || []) as Agendamento[]
    );

    return { success: true, data: agendaEnriquecida };
  } catch (err: any) {
    const mapped = _handleTableMissing(err);
    const message = mapped || err.message || 'Erro desconhecido';
    return { success: false, error: message };
  }
};


/**
 * Marca um agendamento como confirmado pelo dentista.
 * Atualiza o status para 'agendado' e garante que o dentista_id esteja definido.
 */
export const agendarAgendamento = async (
  agendamentoId: string,
  dentistaId: string
): Promise<ServiceResult<Agendamento>> => {
  try {
    const admin = getAdminClient();
    const client = admin || supabase;

    // Buscar nome do dentista para enriquecer os lembretes
    let nomeDentista: string | undefined;
    try {
      const { data: dentistaProfile } = await client
        .from('profiles')
        .select('nome')
        .eq('id', dentistaId)
        .maybeSingle();
      nomeDentista = dentistaProfile?.nome;
    } catch { /* não crítico */ }
    
    const updatePayload = { 
      status: 'atribuido_dentista', 
      dentist_id: dentistaId, 
      updated_at: new Date().toISOString() 
    };

    let res = await client
      .from('appointments')
      .update(updatePayload)
      .eq('id', agendamentoId)
      .select();

    if ((res.error || !res.data || res.data.length === 0) && !admin) {
      const fallbackAdmin = getAdminClient();
      if (fallbackAdmin) {
        res = await fallbackAdmin
          .from('appointments')
          .update(updatePayload)
          .eq('id', agendamentoId)
          .select();
      }
    }

    if (res.error) throw res.error;

    const data = res.data?.[0];

    // Invalida cache local
    try {
      const { clearCache } = await import('../utils/cacheService');
      await clearCache();
    } catch (_) {}

    // ── Lembretes: 3 canais (in-app + email + WhatsApp) + push local 24h antes ──
    if (data?.patient_id) {
      // Fire-and-forget: não bloqueia o fluxo principal
      enviarLembretesConsulta({
        agendamento: data as Agendamento,
        nomeDentista,
        modo: 'agendado',
      }).catch((e) => logger.warn('Erro nos lembretes (agendarAgendamento)', e));
    }

    return { success: true, data: (data || { id: agendamentoId, ...updatePayload }) as Agendamento };
  } catch (err: any) {
    // OFFLINE HANDLING
    const state = await NetInfo.fetch();
    if (!state.isConnected || !state.isInternetReachable) {
      console.log('📡 Offline: Enfileirando agendamento (confirmado)...');
      await enqueueOfflineAction('agendarAgendamento', { agendamentoId, dentistaId });
      return { success: true };
    }

    const mapped = _handleTableMissing(err);
    const message = mapped || err.message || 'Erro desconhecido';
    return { success: false, error: message };
  }
};

// Registrar o handler para sincronização offline
registerSyncHandler('agendarAgendamento', async (payload: any) => {
  return agendarAgendamento(payload.agendamentoId, payload.dentistaId);
});

/**
 * Marca um agendamento como confirmado definitivamente.
 * Atualiza o status para 'confirmado'.
 */
export const confirmarAgendamento = async (
  agendamentoId: string,
  dentistaId: string
): Promise<ServiceResult<Agendamento>> => {
  try {
    const admin = getAdminClient();
    const client = admin || supabase;

    // Buscar nome do dentista para enriquecer os lembretes
    let nomeDentista: string | undefined;
    try {
      const { data: dentistaProfile } = await client
        .from('profiles')
        .select('nome')
        .eq('id', dentistaId)
        .maybeSingle();
      nomeDentista = dentistaProfile?.nome;
    } catch { /* não crítico */ }
    
    const updatePayload = { 
      status: 'confirmado_dentista', 
      dentist_id: dentistaId, 
      confirmed_at: new Date().toISOString(), 
      updated_at: new Date().toISOString() 
    };

    let res = await client
      .from('appointments')
      .update(updatePayload)
      .eq('id', agendamentoId)
      .select();

    if ((res.error || !res.data || res.data.length === 0) && !admin) {
      const fallbackAdmin = getAdminClient();
      if (fallbackAdmin) {
        res = await fallbackAdmin
          .from('appointments')
          .update(updatePayload)
          .eq('id', agendamentoId)
          .select();
      }
    }

    if (res.error) throw res.error;

    const data = res.data?.[0];

    // Invalida cache local
    try {
      const { clearCache } = await import('../utils/cacheService');
      await clearCache();
    } catch (_) {}

    // ── Lembretes: 3 canais (in-app + email + WhatsApp) + push local 24h antes ──
    if (data?.patient_id) {
      // Fire-and-forget: não bloqueia o fluxo principal
      enviarLembretesConsulta({
        agendamento: data as Agendamento,
        nomeDentista,
        modo: 'confirmado',
      }).catch((e) => logger.warn('Erro nos lembretes (confirmarAgendamento)', e));
    }

    return { success: true, data: (data || { id: agendamentoId, ...updatePayload }) as Agendamento };
  } catch (err: any) {
    // OFFLINE HANDLING
    const state = await NetInfo.fetch();
    if (!state.isConnected || !state.isInternetReachable) {
      console.log('📡 Offline: Enfileirando confirmação de agendamento...');
      await enqueueOfflineAction('confirmarAgendamento', { agendamentoId, dentistaId });
      return { success: true };
    }

    const mapped = _handleTableMissing(err);
    const message = mapped || err.message || 'Erro desconhecido';
    return { success: false, error: message };
  }
};

// Registrar o handler para sincronização offline
registerSyncHandler('confirmarAgendamento', async (payload: any) => {
  return confirmarAgendamento(payload.agendamentoId, payload.dentistaId);
});

/**
 * Marca um agendamento como realizado (concluído).
 * Atualiza o status para 'realizado'.
 */
export const realizarAgendamento = async (
  agendamentoId: string
): Promise<ServiceResult<Agendamento>> => {
  try {
    const admin = getAdminClient();
    const client = admin || supabase;

    let res = await client
      .from('appointments')
      .update({ status: 'realizado', updated_at: new Date().toISOString() })
      .eq('id', agendamentoId)
      .select();

    if ((res.error || !res.data || res.data.length === 0) && !admin) {
      const fallbackAdmin = getAdminClient();
      if (fallbackAdmin) {
        res = await fallbackAdmin
          .from('appointments')
          .update({ status: 'realizado', updated_at: new Date().toISOString() })
          .eq('id', agendamentoId)
          .select();
      }
    }

    if (res.error) throw res.error;

    const row = res.data?.[0];
    logger.info('Agendamento marcado como realizado', row);

    // Invalida cache local de agendamentos
    try {
      const { clearCache } = await import('../utils/cacheService');
      await clearCache();
    } catch (_) {}

    return { success: true, data: (row || { id: agendamentoId, status: 'realizado' }) as Agendamento };
  } catch (err: any) {
    // OFFLINE HANDLING
    const state = await NetInfo.fetch();
    if (!state.isConnected || !state.isInternetReachable) {
      console.log('📡 Offline: Enfileirando realização de agendamento...');
      await enqueueOfflineAction('realizarAgendamento', { agendamentoId });
      return { success: true };
    }

    const mapped = _handleTableMissing(err);
    const message = mapped || err.message || 'Erro desconhecido';
    return { success: false, error: message };
  }
};

// Registrar o handler para sincronização offline
registerSyncHandler('realizarAgendamento', async (payload: any) => {
  return realizarAgendamento(payload.agendamentoId);
});

/**
 * Cancela um agendamento.
 * Atualiza o status para 'cancelado' diretamente na tabela appointments.
 */
export const cancelarAgendamento = async (
  agendamentoId: string,
  motivo?: string
): Promise<ServiceResult<Agendamento>> => {
  try {
    const admin = getAdminClient();
    const client = admin || supabase;

    const observacoes = motivo ? await _appendObservacoes(
      agendamentoId,
      `Cancelado: ${motivo}`
    ) : undefined;

    const updatePayload: Record<string, any> = {
      status: 'cancelado',
      updated_at: new Date().toISOString()
    };
    if (observacoes !== undefined) {
      updatePayload.notes = observacoes;
    }

    let res = await client
      .from('appointments')
      .update(updatePayload)
      .eq('id', agendamentoId)
      .select();

    if ((res.error || !res.data || res.data.length === 0) && !admin) {
      const fallbackAdmin = getAdminClient();
      if (fallbackAdmin) {
        res = await fallbackAdmin
          .from('appointments')
          .update(updatePayload)
          .eq('id', agendamentoId)
          .select();
      }
    }

    if (res.error) throw res.error;

    const row = res.data?.[0];
    if (row?.patient_id) {
      await notificarAgendamentoPaciente(
        row.patient_id,
        'Agendamento cancelado',
        motivo ? `Seu agendamento foi cancelado: ${motivo}` : 'O seu agendamento foi cancelado.',
        { agendamento_id: agendamentoId }
      );
    }

    // Invalida cache local de agendamentos
    try {
      const { clearCache } = await import('../utils/cacheService');
      await clearCache();
    } catch (_) {}

    return { success: true, data: (row || { id: agendamentoId, status: 'cancelado' }) as Agendamento };
  } catch (err: any) {
    // OFFLINE HANDLING
    const state = await NetInfo.fetch();
    if (!state.isConnected || !state.isInternetReachable) {
      console.log('📡 Offline: Enfileirando cancelamento de agendamento...');
      await enqueueOfflineAction('cancelarAgendamento', { agendamentoId, motivo });
      return { success: true };
    }

    const mapped = _handleTableMissing(err);
    const message = mapped || err.message || 'Erro desconhecido';
    return { success: false, error: message };
  }
};

/**
 * Cancela automaticamente agendamentos de datas passadas que ainda constam como pendentes ou agendados.
 */
export const cancelarAgendamentosPassadosAutomaticamente = async (): Promise<number> => {
  try {
    const pad = (n: number) => String(n).padStart(2, '0');
    const hoje = new Date();
    const hojeStr = `${hoje.getFullYear()}-${pad(hoje.getMonth() + 1)}-${pad(hoje.getDate())}`;

    const admin = getAdminClient();
    const client = admin || supabase;

    const { data: passados, error: buscaError } = await client
      .from('appointments')
      .select('id, appointment_date, dentist_suggested_date')
      .in('status', ['pendente', 'solicitado', 'atribuido_dentista', 'confirmado_dentista', 'confirmado_paciente', 'reagendamento_solicitado'])
      .lt('appointment_date', hojeStr);

    if (buscaError || !passados || passados.length === 0) return 0;

    // Filtrar os que também não têm sugestão futura
    const idsParaCancelar = passados.filter((a: any) => {
      if (a.dentist_suggested_date && a.dentist_suggested_date >= hojeStr) {
        return false;
      }
      return true;
    }).map((a: any) => a.id);

    if (idsParaCancelar.length === 0) return 0;

    const { error: updateError } = await client
      .from('appointments')
      .update({
        status: 'cancelado',
        updated_at: new Date().toISOString()
      })
      .in('id', idsParaCancelar);

    if (!updateError) {
      logger.info(`Cancelados automaticamente ${idsParaCancelar.length} agendamentos passados`);
      return idsParaCancelar.length;
    }
    return 0;
  } catch (e) {
    logger.warn('Erro ao cancelar agendamentos passados automaticamente', e);
    return 0;
  }
};

// Registrar o handler para sincronização offline
registerSyncHandler('cancelarAgendamento', async (payload: any) => {
  return cancelarAgendamento(payload.agendamentoId);
});

/**
 * Busca agendamentos de um paciente específico.
 * Traz todos os agendamentos do paciente ordenados por data.
 */
export const buscarAgendamentosPaciente = async (
  pacienteId: string
): Promise<ServiceResult<Agendamento[]>> => {
  try {
    const client = getAdminClient() || supabase;
    // Busca agendamentos do paciente
    const { data, error } = await withTimeout(client
      .from('appointments')
      .select('*')
      .eq('patient_id', pacienteId)
      .order('appointment_date', { ascending: false }), 10000);

    if (error) throw error;

    // Se não há dados, retorna array vazio
    if (!data || data.length === 0) {
      return { success: true, data: [] };
    }

    // Busca informações do dentista se existir
    const dentistIds = [...new Set((data as any[]).map((a: any) => a.dentist_id || a.dentista_id).filter(Boolean))];
    
    let dentistasById: Record<string, any> = {};
    if (dentistIds.length > 0) {
      const { data: dentistas, error: dentistasError } = await client
        .from('profiles')
        .select('id, nome, especialidade')
        .in('id', dentistIds);

      if (!dentistasError && dentistas) {
        dentistasById = Object.fromEntries(dentistas.map((d: any) => [d.id, d]));
      }
    }

    // Enriquecer dados com informações do dentista
    const agendamentosEnriquecidos = (data as any[]).map((ag: any) => {
      const dId = ag.dentist_id || ag.dentista_id;
      return {
        ...ag,
        dentista: dId ? dentistasById[dId] : null,
      };
    });

    return { success: true, data: agendamentosEnriquecidos as Agendamento[] };
  } catch (err: any) {
    const mapped = _handleTableMissing(err);
    const message = mapped || err.message || 'Erro desconhecido';
    return { success: false, error: message };
  }
};

const _appendObservacoes = async (
  agendamentoId: string,
  nota: string
): Promise<string | null> => {
  const client = getAdminClient() || supabase;
  const { data, error } = await client
    .from('appointments')
    .select('notes')
    .eq('id', agendamentoId)
    .maybeSingle();

  if (error || !data) {
    return nota;
  }

  const textoAtual = data.notes || '';
  return textoAtual ? `${textoAtual}\n${nota}` : nota;
};

export const buscarAgendamentosPendentes = async (): Promise<ServiceResult<Agendamento[]>> => {
  try {
    const client = getAdminClient() || supabase;
    const { data, error } = await withTimeout(
      client
        .from('appointments')
        .select('*')
        .eq('status', 'pendente')
        .order('created_at', { ascending: false }),
      10000
    );

    if (error) throw error;

    const agendamentos = await enrichAgendamentosWithPacientes((data || []) as Agendamento[]);
    return { success: true, data: agendamentos };
  } catch (err: any) {
    const mapped = _handleTableMissing(err);
    const message = mapped || err.message || 'Erro desconhecido';
    return { success: false, error: message };
  }
};

export const buscarAgendamentoPorId = async (
  agendamentoId: string
): Promise<ServiceResult<Agendamento>> => {
  try {
    const client = getAdminClient() || supabase;
    const { data, error } = await client
      .from('appointments')
      .select('*')
      .eq('id', agendamentoId)
      .maybeSingle();

    if (error) throw error;
    if (!data) {
      return { success: false, error: 'Agendamento não encontrado' };
    }

    const [agendamento] = await enrichAgendamentosWithPacientes([data as Agendamento]);
    return { success: true, data: agendamento };
  } catch (err: any) {
    const mapped = _handleTableMissing(err);
    const message = mapped || err.message || 'Erro desconhecido';
    return { success: false, error: message };
  }
};

export const rejeitarAgendamento = async (
  agendamentoId: string,
  motivo: string
): Promise<ServiceResult<Agendamento>> => {
  try {
    const observacoes = await _appendObservacoes(
      agendamentoId,
      `Rejeitado pelo dentista: ${motivo}`
    );

    const admin = getAdminClient();
    const client = admin || supabase;
    
    const updatePayload = { 
      status: 'rejeitado_dentista', 
      notes: observacoes, 
      updated_at: new Date().toISOString() 
    };

    let res = await client
      .from('appointments')
      .update(updatePayload)
      .eq('id', agendamentoId)
      .select();

    if ((res.error || !res.data || res.data.length === 0) && !admin) {
      const fallbackAdmin = getAdminClient();
      if (fallbackAdmin) {
        res = await fallbackAdmin
          .from('appointments')
          .update(updatePayload)
          .eq('id', agendamentoId)
          .select();
      }
    }

    if (res.error) throw res.error;

    const data = res.data?.[0];

    // Invalida cache local
    try {
      const { clearCache } = await import('../utils/cacheService');
      await clearCache();
    } catch (_) {}

    if (data?.patient_id) {
      await notificarAgendamentoPaciente(
        data.patient_id,
        'Agendamento rejeitado',
        'O dentista rejeitou sua consulta. Por favor, aguarde nova resposta do secretário.',
        { agendamento_id: agendamentoId }
      );
    }

    return { success: true, data: (data || { id: agendamentoId, ...updatePayload }) as Agendamento };
  } catch (err: any) {
    const state = await NetInfo.fetch();
    if (!state.isConnected || !state.isInternetReachable) {
      console.log('📡 Offline: Enfileirando rejeição de agendamento...');
      await enqueueOfflineAction('rejeitarAgendamento', { agendamentoId, motivo });
      return { success: true };
    }

    const mapped = _handleTableMissing(err);
    const message = mapped || err.message || 'Erro desconhecido';
    return { success: false, error: message };
  }
};

registerSyncHandler('rejeitarAgendamento', async (payload: any) => {
  return rejeitarAgendamento(payload.agendamentoId, payload.motivo);
});

export const rejeitarSugestaoPaciente = async (
  agendamentoId: string
): Promise<ServiceResult<Agendamento>> => {
  try {
    const admin = getAdminClient();
    const client = admin || supabase;
    
    const updatePayload = { 
      status: 'pendente',
      dentist_id: null,
      dentist_suggested_date: null,
      dentist_suggested_time: null,
      updated_at: new Date().toISOString()
    };

    let res = await client
      .from('appointments')
      .update(updatePayload)
      .eq('id', agendamentoId)
      .select();

    if ((res.error || !res.data || res.data.length === 0) && !admin) {
      const fallbackAdmin = getAdminClient();
      if (fallbackAdmin) {
        res = await fallbackAdmin
          .from('appointments')
          .update(updatePayload)
          .eq('id', agendamentoId)
          .select();
      }
    }

    if (res.error) throw res.error;

    const data = res.data?.[0];

    // Invalida cache local
    try {
      const { clearCache } = await import('../utils/cacheService');
      await clearCache();
    } catch (_) {}

    return { success: true, data: (data || { id: agendamentoId, ...updatePayload }) as Agendamento };
  } catch (err: any) {
    const mapped = _handleTableMissing(err);
    return { success: false, error: mapped || err.message };
  }
};

export const sugerirNovoHorario = async (
  agendamentoId: string,
  dentistaId: string,
  novoHorario: string,
  nota?: string
): Promise<ServiceResult<Agendamento>> => {
  try {
    // Extrair data e hora
    let appointmentDate = '';
    let appointmentTime = '08:00:00';
    if (novoHorario.includes('T')) {
      const parts = novoHorario.split('T');
      appointmentDate = parts[0];
      const timePart = parts[1].replace('Z', '');
      appointmentTime = timePart.length >= 5 ? timePart.substring(0, 8) : '08:00:00';
      if (appointmentTime.length === 5) appointmentTime += ':00';
    } else if (novoHorario.includes(' ')) {
      const [d, t] = novoHorario.split(' ');
      appointmentDate = d;
      appointmentTime = t.length >= 5 ? t.substring(0, 8) : '08:00:00';
      if (appointmentTime.length === 5) appointmentTime += ':00';
    } else {
      appointmentDate = novoHorario;
    }

    const observacoes = await _appendObservacoes(
      agendamentoId,
      nota || `Novo horário sugerido pelo dentista: ${appointmentDate} às ${appointmentTime.substring(0, 5)}`
    );

    const admin = getAdminClient();
    const client = admin || supabase;
    
    const updatePayload = { 
      status: 'reagendamento_solicitado',
      notes: observacoes, 
      dentist_id: dentistaId,
      dentist_suggested_date: appointmentDate,
      dentist_suggested_time: appointmentTime,
      updated_at: new Date().toISOString()
    };

    let res = await client
      .from('appointments')
      .update(updatePayload)
      .eq('id', agendamentoId)
      .select();

    if ((res.error || !res.data || res.data.length === 0) && !admin) {
      const fallbackAdmin = getAdminClient();
      if (fallbackAdmin) {
        res = await fallbackAdmin
          .from('appointments')
          .update(updatePayload)
          .eq('id', agendamentoId)
          .select();
      }
    }

    if (res.error) throw res.error;

    const data = res.data?.[0];

    // Invalida cache local
    try {
      const { clearCache } = await import('../utils/cacheService');
      await clearCache();
    } catch (_) {}

    if (data?.patient_id) {
      const formattedDate = `${appointmentDate} às ${appointmentTime.substring(0, 5)}`;
      await notificarAgendamentoPaciente(
        data.patient_id,
        'Novo horário sugerido',
        `O dentista sugeriu um novo horário para sua consulta: ${formattedDate}. Por favor, confirme para reagendar.`,
        { agendamento_id: agendamentoId }
      );
      await scheduleAppointmentReminder(
        'Lembrete do novo horário sugerido',
        `Você tem uma consulta sugerida para ${formattedDate}. Confirme ou solicite nova data.`,
        novoHorario
      );
    }

    return { success: true, data: (data || { id: agendamentoId, ...updatePayload }) as Agendamento };
  } catch (err: any) {
    const state = await NetInfo.fetch();
    if (!state.isConnected || !state.isInternetReachable) {
      console.log('📡 Offline: Enfileirando sugestão de horário...');
      await enqueueOfflineAction('sugerirNovoHorario', { agendamentoId, dentistaId, novoHorario, nota });
      return { success: true };
    }

    const mapped = _handleTableMissing(err);
    const message = mapped || err.message || 'Erro desconhecido';
    return { success: false, error: message };
  }
};

registerSyncHandler('sugerirNovoHorario', async (payload: any) => {
  return sugerirNovoHorario(payload.agendamentoId, payload.dentistaId, payload.novoHorario, payload.nota);
});

export const buscarValorEstimadoPlano = async (
  pacienteId: string,
  triagemId?: string
): Promise<{ estimado: number; concluido: number }> => {
  try {
    let query = supabase
      .from('planos_tratamento')
      .select('id')
      .eq('paciente_id', pacienteId);
      
    if (triagemId) {
      query = query.eq('triagem_id', triagemId);
    }
    
    // Pegar o plano mais recente
    const { data: planos } = await query.order('created_at', { ascending: false }).limit(1);

    if (!planos || planos.length === 0) {
      return { estimado: 0, concluido: 0 };
    }

    const planoId = planos[0].id;

    // Buscar procedimentos
    const { data: procedimentos } = await supabase
      .from('procedimentos_tratamento')
      .select('valor, status')
      .eq('plano_id', planoId);

    if (!procedimentos || procedimentos.length === 0) {
      return { estimado: 0, concluido: 0 };
    }

    let estimado = 0;
    let concluido = 0;

    procedimentos.forEach((p: any) => {
      const v = parseFloat(p.valor) || 0;
      estimado += v;
      if (p.status === 'concluido') {
        concluido += v;
      }
    });

    return { estimado, concluido };
  } catch (err) {
    console.error('Erro ao buscar valor estimado do plano:', err);
    return { estimado: 0, concluido: 0 };
  }
};

export const enrichAgendamentosComValorPlano = async (agendamentos: Agendamento[]): Promise<Agendamento[]> => {
  if (!agendamentos.length) return [];
  try {
    const pacienteIds = [...new Set(agendamentos.map(a => a.patient_id).filter(Boolean))];
    if (!pacienteIds.length) return agendamentos;

    const { data: planos } = await supabase
      .from('planos_tratamento')
      .select('id, paciente_id')
      .in('paciente_id', pacienteIds);

    if (!planos || planos.length === 0) return agendamentos;

    const planoIds = planos.map(p => p.id);
    const { data: procedimentos } = await supabase
      .from('procedimentos_tratamento')
      .select('plano_id, valor, status')
      .in('plano_id', planoIds);

    const procs = procedimentos || [];
    
    return agendamentos.map(agen => {
      if (!agen.patient_id) return agen;
      const pacientePlanos = planos.filter(p => p.paciente_id === agen.patient_id);
      if (!pacientePlanos.length) return agen;

      // Pegamos todos os procedimentos deste paciente (através dos planos)
      const pIds = pacientePlanos.map(p => p.id);
      const mProcs = procs.filter(p => pIds.includes(p.plano_id));
      
      let estimado = 0;
      for (const p of mProcs) {
        estimado += parseFloat(p.valor) || 0;
      }
      
      if (estimado > 0) {
        return { ...agen, valor_estimado_plano: estimado };
      }
      return agen;
    });
  } catch (err) {
    console.warn('Erro ao enriquecer com valor de plano', err);
    return agendamentos;
  }
};

/**
 * Atualiza campos arbitrários de um agendamento (uso paciente/interno)
 */
export const updateAgendamento = async (
  agendamentoId: string,
  payload: Partial<Record<string, any>>
): Promise<ServiceResult<null>> => {
  try {
    const { error } = await supabase
      .from('appointments')
      .update({ ...payload, updated_at: new Date().toISOString() })
      .eq('id', agendamentoId);
    if (error) throw error;
    return { success: true, data: null };
  } catch (err: any) {
    return { success: false, error: err.message || 'Erro ao actualizar agendamento' };
  }
};
