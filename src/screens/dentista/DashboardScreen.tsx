import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { BottomTabScreenProps } from '@react-navigation/bottom-tabs';
import { Ionicons } from '@expo/vector-icons';
import { FlatList, RefreshControl, StyleSheet, Text, TouchableOpacity, View, Image } from 'react-native';
import Toast from 'react-native-toast-message';
import { logger } from '../../utils/logger';
import { useAuth } from '../../contexts/AuthContext';
import { supabase } from '../../config/supabase';
import { DentistaTabParamList } from '../../navigation/types';
import { Agendamento, ServiceResult, buscarAgendaDentista, buscarTodosAgendamentosDentista } from '../../services/agendamentoService';
import { buscarContadoresDentista, buscarTriagensDentista, Contadores, Triagem } from '../../services/triagemService';
import {
  exportarAnamnesePdf,
  exportarHistoricoPacientePdf,
  exportarPlanoTratamentoPdf,
  exportarPrescricaoPdf,
} from '../../services/pdfReportService';
import { COLORS, SHADOWS, SIZES } from '../../styles/theme';
import { PRIORIDADE, STATUS_AGENDAMENTO, STATUS_TRIAGEM, TIPOS_CONSULTA, APPOINTMENT_STATUS } from '../../utils/constants';
import { formatRelativeTime } from '../../utils/helpers';
import { getEspecialidadeConfig, EspecialidadeConfig } from '../../config/specialtyConfig';
import { 
  buscarTratamentosFinanceirosDentista, 
  buildDentistBillingHtml 
} from '../../services/relatorioService';
import { exportHtmlAsPdf } from '../../utils/pdfExportUtils';
import { useRealtimeRefresh } from '../../hooks/useRealtimeRefresh';

type Props = BottomTabScreenProps<DentistaTabParamList, 'Dashboard'>;
type ListaItem = Triagem | Agendamento;
type DocumentoTipo = 'anamnese' | 'plano' | 'prescricao';

type DocumentoRecente = {
  id: string;
  tipo: DocumentoTipo;
  pacienteId: string;
  pacienteNome: string;
  data: string;
  quantidade?: number;
};

type PacienteClinico = {
  pacienteId: string;
  pacienteNome: string;
  triagemId?: string;
};

const CONTADORES_DEFAULT: Contadores = { pendente: 0, urgente: 0, respondido: 0, total: 0, realizados: 0 };
const PRECO_POR_TIPO: Record<string, number> = { consulta: 25000, avaliacao: 30000, retorno: 15000, urgencia: 45000, raio_x: 20000, panoramico: 35000, profilaxia: 22000, branqueamento: 60000, canal: 90000, ortodontia: 120000, restauracao: 40000 };

const currency = (value: number | string | undefined) => {
  const amount = Number(value || 0);
  if (isNaN(amount)) return '0 Kz';
  return amount.toLocaleString('pt-AO', { minimumFractionDigits: 0 }).replace(/,/g, '.') + ' Kz';
};

const DashboardScreen: React.FC<Props> = ({ navigation }) => {
  const { profile } = useAuth();
  const [triagens, setTriagens] = useState<Triagem[]>([]);
  const [agendamentos, setAgendamentos] = useState<Agendamento[]>([]);
  const [agendaHoje, setAgendaHoje] = useState<Agendamento[]>([]);
  const [procedimentosFin, setProcedimentosFin] = useState<any[]>([]);
  const [contadores, setContadores] = useState<Contadores>(CONTADORES_DEFAULT);
  const [documentosRecentes, setDocumentosRecentes] = useState<DocumentoRecente[]>([]);
  const [tratamentosPendentes, setTratamentosPendentes] = useState(0);
  const [prescricoesEmitidas, setPrescricoesEmitidas] = useState(0);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [filtroAtivo, setFiltroAtivo] = useState<'todos' | 'pendente' | 'urgente' | 'respondido' | 'realizados'>('todos');
  const [pacienteSelecionadoId, setPacienteSelecionadoId] = useState<string | undefined>();
  const hasLoadedRef = useRef(false);

  // Configuração por especialidade
  const specConfig: EspecialidadeConfig = useMemo(
    () => getEspecialidadeConfig(profile?.especialidade),
    [profile?.especialidade]
  );

  const carregarDocumentacaoClinica = useCallback(async () => {
    if (!profile?.id) return;

    const [anamnesesRes, planosRes, prescricoesRes, prescricoesCountRes] = await Promise.all([
      supabase
        .from('anamneses')
        .select('id, paciente_id, updated_at, created_at, paciente:profiles!paciente_id(nome)')
        .eq('dentista_id', profile.id)
        .order('updated_at', { ascending: false })
        .limit(6),
      supabase
        .from('planos_tratamento')
        .select('id, paciente_id, updated_at, created_at, paciente:profiles!paciente_id(nome)')
        .eq('dentista_id', profile.id)
        .order('updated_at', { ascending: false })
        .limit(6),
      supabase
        .from('prescricoes')
        .select('id, paciente_id, created_at, paciente:profiles!paciente_id(nome)')
        .eq('dentista_id', profile.id)
        .order('created_at', { ascending: false })
        .limit(50),
      supabase
        .from('prescricoes')
        .select('id', { count: 'exact', head: true })
        .eq('dentista_id', profile.id),
    ]);

    const anamnesesRaw = anamnesesRes.data || [];
    const planosRaw = planosRes.data || [];
    const prescricoesRaw = prescricoesRes.data || [];

    const getPatientName = (item: any) => {
      const p = item.paciente;
      if (Array.isArray(p)) return p[0]?.nome || 'Paciente';
      return (p as any)?.nome || 'Paciente';
    };

    // Agrupar prescrições por paciente: apenas UM item por paciente contendo todas as suas prescrições
    const prescricoesPorPaciente = new Map<string, DocumentoRecente>();
    prescricoesRaw.forEach((item: any) => {
      if (!item.paciente_id) return;
      const existing = prescricoesPorPaciente.get(item.paciente_id);
      if (!existing) {
        prescricoesPorPaciente.set(item.paciente_id, {
          id: `prescricao-${item.paciente_id}`,
          tipo: 'prescricao',
          pacienteId: item.paciente_id,
          pacienteNome: getPatientName(item),
          data: item.created_at,
          quantidade: 1,
        });
      } else {
        existing.quantidade = (existing.quantidade || 1) + 1;
        if (new Date(item.created_at || 0).getTime() > new Date(existing.data || 0).getTime()) {
          existing.data = item.created_at;
        }
      }
    });

    // Deduplicar anamneses e planos por paciente também (mantendo o mais recente)
    const anamnesesUnicas = new Map<string, DocumentoRecente>();
    anamnesesRaw.forEach((item: any) => {
      if (!item.paciente_id || anamnesesUnicas.has(item.paciente_id)) return;
      anamnesesUnicas.set(item.paciente_id, {
        id: `anamnese-${item.paciente_id}`,
        tipo: 'anamnese',
        pacienteId: item.paciente_id,
        pacienteNome: getPatientName(item),
        data: item.updated_at || item.created_at,
      });
    });

    const planosUnicos = new Map<string, DocumentoRecente>();
    planosRaw.forEach((item: any) => {
      if (!item.paciente_id || planosUnicos.has(item.paciente_id)) return;
      planosUnicos.set(item.paciente_id, {
        id: `plano-${item.paciente_id}`,
        tipo: 'plano',
        pacienteId: item.paciente_id,
        pacienteNome: getPatientName(item),
        data: item.updated_at || item.created_at,
      });
    });

    const docsRecentesArray: DocumentoRecente[] = [
      ...Array.from(anamnesesUnicas.values()),
      ...Array.from(planosUnicos.values()),
      ...Array.from(prescricoesPorPaciente.values()),
    ]
      .filter((item) => !!item.pacienteId)
      .sort((a, b) => new Date(b.data || 0).getTime() - new Date(a.data || 0).getTime())
      .slice(0, 6);

    let pendentesCount = 0;
    const { data: pIds } = await supabase.from('planos_tratamento').select('id').eq('dentista_id', profile.id);
    const planoIds = (pIds || []).map(p => p.id);
    
    if (planoIds.length > 0) {
      const { count } = await supabase
        .from('procedimentos_tratamento')
        .select('id', { count: 'exact', head: true })
        .in('plano_id', planoIds)
        .not('status', 'in', '("concluido","cancelado")');
      pendentesCount = count || 0;
    }

    setDocumentosRecentes(docsRecentesArray);
    setTratamentosPendentes(pendentesCount);
    setPrescricoesEmitidas(prescricoesCountRes.count || 0);
  }, [profile?.id]);

  const carregarDados = useCallback(async () => {
    if (!profile?.id) return;
    if (!hasLoadedRef.current) {
      setLoading(true);
    }

    const [contResult, triResult, agResult, hojeResult, finResult] = await Promise.all([
      buscarContadoresDentista(profile.id).catch(e => ({ success: false, data: CONTADORES_DEFAULT, error: e.message })),
      buscarTriagensDentista(profile.id, { minimal: true, limit: 200 }).catch(e => ({ success: false, data: [], error: e.message })),
      buscarTodosAgendamentosDentista(profile.id).catch(e => ({ success: false, data: [], error: e.message })),
      buscarAgendaDentista(profile.id, new Date()).catch(e => ({ success: false, data: [], error: e.message })),
      buscarTratamentosFinanceirosDentista(profile.id, { limit: 10 }).catch(e => ({ success: false, data: [], error: e.message }))
    ]);

    const contData = contResult.success ? contResult.data ?? CONTADORES_DEFAULT : CONTADORES_DEFAULT;
    let triData = triResult.success ? triResult.data ?? [] : [];
    let agData = agResult.success ? agResult.data ?? [] : [];

    // Fail-safe: se o contador indica realizados > 0 mas nenhuma das listas carregou itens realizados,
    // faz busca direta nas tabelas triagens e appointments pelo status 'realizado'
    const temRealizadoCarregado =
      triData.some((t) => String(t.status || '').trim().toLowerCase() === 'realizado') ||
      agData.some((a) => {
        const s = String(a.status || '').trim().toLowerCase();
        const as = String((a as any).agendamento_status || '').trim().toLowerCase();
        return s === 'realizado' || as === 'realizado';
      });

    if (contData.realizados > 0 && !temRealizadoCarregado) {
      try {
        const [realTriRes, realAgRes] = await Promise.all([
          supabase
            .from('triagens')
            .select('*')
            .eq('dentista_id', profile.id)
            .ilike('status', 'realizado'),
          supabase
            .from('appointments')
            .select('*')
            .eq('dentist_id', profile.id)
            .ilike('status', 'realizado'),
        ]);

        const extraTris = (realTriRes.data || []) as Triagem[];
        const extraAgs = (realAgRes.data || []) as Agendamento[];

        const extraPatientIds = Array.from(
          new Set([
            ...extraTris.map((t) => t.paciente_id),
            ...extraAgs.map((a) => a.patient_id),
          ].filter(Boolean))
        ) as string[];

        let nomesMap: Record<string, any> = {};
        if (extraPatientIds.length > 0) {
          const { data: profs } = await supabase
            .from('profiles')
            .select('id, nome, telefone, email')
            .in('id', extraPatientIds);
          if (profs) {
            nomesMap = Object.fromEntries(profs.map((p: any) => [p.id, p]));
          }
        }

        if (extraTris.length > 0) {
          const existingTriIds = new Set(triData.map((t) => t.id));
          const mergedTris = extraTris
            .filter((t) => !existingTriIds.has(t.id))
            .map((t) => ({ ...t, paciente: t.paciente || nomesMap[t.paciente_id || ''] }));
          triData = [...triData, ...mergedTris];
        }

        if (extraAgs.length > 0) {
          const existingAgIds = new Set(agData.map((a) => a.id));
          const mergedAgs = extraAgs
            .filter((a) => !existingAgIds.has(a.id))
            .map((a) => ({ ...a, paciente: a.paciente || nomesMap[a.patient_id || ''] }));
          agData = [...agData, ...mergedAgs];
        }
      } catch (fallbackErr) {
        logger.warn('Dashboard: fallback de realizados falhou:', fallbackErr);
      }
    }

    setContadores(contData);
    setTriagens(triData);
    setAgendamentos(agData);
    setAgendaHoje(hojeResult.success ? hojeResult.data ?? [] : []);
    setProcedimentosFin(finResult.success ? finResult.data ?? [] : []);

    const errors = [contResult, triResult, agResult, hojeResult].filter(r => !r.success).length;
    if (errors > 0) {
      logger.warn(`Dashboard: ${errors}/4 services failed on ${Platform.OS}, showing partial data`);
    }

    await carregarDocumentacaoClinica();
    hasLoadedRef.current = true;
    setLoading(false);
  }, [carregarDocumentacaoClinica, profile?.id]);

  useFocusEffect(useCallback(() => { void carregarDados(); }, [carregarDados]));

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await carregarDados();
    setRefreshing(false);
  }, [carregarDados]);

  useRealtimeRefresh({
    enabled: !!profile?.id,
    debounceMs: 900,
    shouldRefresh: (event) => {
      const dentistId = profile?.id;
      if (!dentistId) return false;

      if (event.table === 'triagens') {
        return String(event.new?.dentista_id || event.old?.dentista_id || '') === dentistId;
      }

      if (event.table === 'appointments') {
        return String(event.new?.dentist_id || event.old?.dentist_id || '') === dentistId;
      }

      // DocumentaÃ§Ã£o clÃ­nica e financeiro
      if (
        event.table === 'respostas_triagem' ||
        event.table === 'procedimentos_tratamento' ||
        event.table === 'planos_tratamento' ||
        event.table === 'anamneses' ||
        event.table === 'prescricoes' ||
        event.table === 'profiles'
      ) {
        return true;
      }

      return false;
    },
    refresh: () => {
      void carregarDados();
    },
  });

  const dashboard = useMemo(() => {
    const now = new Date();
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const weekStart = new Date(start);
    weekStart.setDate(weekStart.getDate() - 6);
    const agendaSemana = agendamentos.filter((item) => new Date(item.appointment_date || 0) >= weekStart);
    const realizadosHoje = agendaHoje.filter((item) => item.status === 'realizado');
    const realizadosSemana = agendaSemana.filter((item) => item.status === 'realizado');
    const canceladosSemana = agendaSemana.filter((item) => item.status === 'cancelado');
    const proximos = [...agendaHoje]
      .filter((item) => ['agendado', 'confirmado', 'confirmado_paciente', 'notificado_paciente', 'atribuido_dentista'].includes(item.status || '') && new Date(item.appointment_date || 0) >= now)
      .sort((a, b) => new Date(a.appointment_date || 0).getTime() - new Date(b.appointment_date || 0).getTime())
      .slice(0, 3);
    const atrasados = agendaHoje.filter((item) => ['agendado', 'confirmado', 'confirmado_paciente', 'notificado_paciente'].includes(item.status || '') && new Date(item.appointment_date || 0) < now);
    
    // Obter real receita hoje e semana usando pagamentos parciais / total
    const getPago = (p: any) => Number(p.valor_pago !== undefined && p.valor_pago !== null ? p.valor_pago : (p.status_financeiro === 'pago' ? (p.valor || 0) : 0));
    
    const pagosHoje = procedimentosFin.filter(p => {
      if (!p.updated_at && !p.data_hora && !p.created_at) return false;
      const d = new Date(p.updated_at || p.data_hora || p.created_at);
      return d.toDateString() === now.toDateString() && getPago(p) > 0;
    });
    
    const pagosSemana = procedimentosFin.filter(p => {
      if (!p.updated_at && !p.data_hora && !p.created_at) return false;
      const d = new Date(p.updated_at || p.data_hora || p.created_at);
      return d >= weekStart && getPago(p) > 0;
    });

    const receitaHoje = pagosHoje.reduce((sum, item) => sum + getPago(item), 0);
    const receitaSemana = pagosSemana.reduce((sum, item) => sum + getPago(item), 0);

    const procedimentosMap = realizadosSemana.reduce((acc, item) => {
      const tipo = item.tipo || 'consulta';
      acc[tipo] = (acc[tipo] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);
    const procedimentos = Object.entries(procedimentosMap).sort((a, b) => b[1] - a[1]).slice(0, 3);
    const taxaFaltas = canceladosSemana.length + realizadosSemana.length > 0
      ? (canceladosSemana.length / (canceladosSemana.length + realizadosSemana.length)) * 100
      : 0;

    return {
      proximos,
      atrasados,
      receitaHoje,
      receitaSemana,
      faltasSemana: canceladosSemana.length,
      atendidosHoje: new Set(realizadosHoje.map((item) => item.patient_id).filter(Boolean)).size,
      atendidosSemana: new Set(realizadosSemana.map((item) => item.patient_id).filter(Boolean)).size,
      procedimentos,
      taxaFaltas,
    };
  }, [agendaHoje, agendamentos, procedimentosFin]);

  const pacienteFoco = useMemo(() => {
    const proximoAgendamento = [...agendaHoje]
      .sort((a, b) => new Date(a.appointment_date || 0).getTime() - new Date(b.appointment_date || 0).getTime())
      .find((item) => !!item.patient_id);

    const triagemRelacionada = triagens.find((item) => item.paciente_id === proximoAgendamento?.patient_id)
      || triagens.find((item) => !!item.paciente_id);

    const pacienteId = triagemRelacionada?.paciente_id || proximoAgendamento?.patient_id;
    const pacienteNome =
      triagemRelacionada?.paciente?.nome ||
      proximoAgendamento?.paciente?.nome ||
      documentosRecentes.find((item) => item.pacienteId === pacienteId)?.pacienteNome;

    return {
      pacienteId,
      pacienteNome: pacienteNome || 'Paciente',
      triagemId: triagemRelacionada?.id,
    };
  }, [agendaHoje, documentosRecentes, triagens]);

  const pacientesClinicos = useMemo<PacienteClinico[]>(() => {
    const pacientesMap = new Map<string, PacienteClinico>();

    triagens.forEach((item) => {
      if (!item.paciente_id) return;
      pacientesMap.set(item.paciente_id, {
        pacienteId: item.paciente_id,
        pacienteNome: item.paciente?.nome || documentosRecentes.find((doc) => doc.pacienteId === item.paciente_id)?.pacienteNome || 'Paciente',
        triagemId: item.id,
      });
    });

    agendaHoje.forEach((item) => {
      if (!item.patient_id || pacientesMap.has(item.patient_id)) return;
      pacientesMap.set(item.patient_id, {
        pacienteId: item.patient_id,
        pacienteNome: item.paciente?.nome || documentosRecentes.find((doc) => doc.pacienteId === item.patient_id)?.pacienteNome || 'Paciente',
      });
    });

    documentosRecentes.forEach((item) => {
      if (!item.pacienteId || pacientesMap.has(item.pacienteId)) return;
      pacientesMap.set(item.pacienteId, {
        pacienteId: item.pacienteId,
        pacienteNome: item.pacienteNome || 'Paciente',
      });
    });

    return Array.from(pacientesMap.values()).sort((a, b) => a.pacienteNome.localeCompare(b.pacienteNome));
  }, [agendaHoje, documentosRecentes, triagens]);

  useEffect(() => {
    if (!pacientesClinicos.length) {
      if (pacienteSelecionadoId) setPacienteSelecionadoId(undefined);
      return;
    }

    const pacienteValido = pacientesClinicos.some((item) => item.pacienteId === pacienteSelecionadoId);
    if (pacienteValido) return;

    setPacienteSelecionadoId(pacienteFoco.pacienteId || pacientesClinicos[0]?.pacienteId);
  }, [pacienteFoco.pacienteId, pacienteSelecionadoId, pacientesClinicos]);

  const pacienteClinicoAtivo = useMemo(() => {
    return pacientesClinicos.find((item) => item.pacienteId === pacienteSelecionadoId) || (
      pacienteFoco.pacienteId
        ? {
            pacienteId: pacienteFoco.pacienteId,
            pacienteNome: pacienteFoco.pacienteNome,
            triagemId: pacienteFoco.triagemId,
          }
        : undefined
    );
  }, [pacienteFoco.pacienteId, pacienteFoco.pacienteNome, pacienteFoco.triagemId, pacienteSelecionadoId, pacientesClinicos]);

  const resolverTriagemPaciente = useCallback(async (pacienteId?: string) => {
    if (!pacienteId) return undefined;

    const triagemLocal = triagens.find((item) => item.paciente_id === pacienteId)?.id;
    if (triagemLocal) return triagemLocal;

    const { data } = await supabase
      .from('triagens')
      .select('id')
      .eq('paciente_id', pacienteId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    return data?.id;
  }, [triagens]);

  const abrirModuloClinico = useCallback(async (screen: 'Anamnese' | 'PlanoTratamento' | 'Prescricao' | 'EvolucaoClinica') => {
    // 1. Identificar paciente para usar (ativo selecionado, em foco, da agenda ou das triagens)
    let pacienteParaUsar = pacienteClinicoAtivo || (
      pacienteFoco.pacienteId ? {
        pacienteId: pacienteFoco.pacienteId,
        pacienteNome: pacienteFoco.pacienteNome,
        triagemId: pacienteFoco.triagemId,
      } : null
    );

    // Se ainda não houver paciente identificado, tentar o primeiro paciente clínico ou paciente de hoje
    if (!pacienteParaUsar?.pacienteId && pacientesClinicos.length > 0) {
      pacienteParaUsar = pacientesClinicos[0];
    }

    if (!pacienteParaUsar?.pacienteId) {
      // Buscar no banco o paciente mais recente atendido por este dentista
      try {
        const { data: ultimosAgs } = await supabase
          .from('appointments')
          .select('patient_id, paciente:profiles!patient_id(nome)')
          .eq('dentist_id', profile?.id)
          .order('appointment_date', { ascending: false })
          .limit(1);

        if (ultimosAgs && ultimosAgs.length > 0 && ultimosAgs[0].patient_id) {
          pacienteParaUsar = {
            pacienteId: ultimosAgs[0].patient_id,
            pacienteNome: (ultimosAgs[0] as any).paciente?.nome || 'Paciente',
          };
        }
      } catch (e) {
        // silencioso
      }
    }

    if (!pacienteParaUsar?.pacienteId) {
      Toast.show({
        type: 'info',
        text1: 'Selecione um Paciente',
        text2: 'Selecione um paciente ou consulta na agenda para abrir este módulo clínico.',
      });
      return;
    }

    const triagemId = pacienteParaUsar.triagemId || (await resolverTriagemPaciente(pacienteParaUsar.pacienteId)) || '';

    // Se for EvolucaoClinica, não deve bloquear caso não tenha triagem
    if (!triagemId && screen !== 'EvolucaoClinica') {
      Toast.show({
        type: 'info',
        text1: 'Triagem não encontrada',
        text2: 'Este paciente ainda não possui triagem vinculada.',
      });
      return;
    }

    const nav = navigation.getParent<any>() || navigation;
    nav.navigate(screen, {
      triagemId,
      pacienteId: pacienteParaUsar.pacienteId,
      pacienteNome: pacienteParaUsar.pacienteNome,
    });
  }, [navigation, pacienteClinicoAtivo, pacienteFoco, pacientesClinicos, profile?.id, resolverTriagemPaciente]);

  const handleImprimirFaturacao = useCallback(async () => {
    if (!profile?.id) return;
    
    // Se já temos os dados carregados recentemente, usamos eles em vez de buscar denovo
    if (procedimentosFin && procedimentosFin.length > 0 && !refreshing) {
       const html = buildDentistBillingHtml(profile.nome || 'Dentista', procedimentosFin, profile.nome);
       void exportHtmlAsPdf(html, `faturacao-${profile.nome?.split(' ')[0]}-${new Date().toISOString().split('T')[0]}.pdf`);
       Toast.show({ type: 'success', text1: 'Relatórios gerados (dados rápidos)' });
       return;
    }

    setLoading(true);
    try {
      // Busca completa para o relatório de impressão (sem limite)
      const res = await buscarTratamentosFinanceirosDentista(profile.id);
      if (!res.success) throw new Error(res.error);
      
      const html = buildDentistBillingHtml(profile.nome || 'Dentista', res.data || [], profile.nome);
      const pdfRes = await exportHtmlAsPdf(html, `faturacao-${profile.nome?.split(' ')[0]}-${new Date().toISOString().split('T')[0]}.pdf`);
      
      if (!pdfRes.success) throw new Error(pdfRes.error);
      Toast.show({ type: 'success', text1: 'Relatório gerado com sucesso' });
    } catch (error: any) {
      Toast.show({ type: 'error', text1: 'Erro ao gerar relatório', text2: error.message });
    } finally {
      setLoading(false);
    }
  }, [profile, procedimentosFin, refreshing]);

  const gerarPdfDocumento = useCallback(async (tipo: DocumentoTipo | 'historico', pacienteId?: string) => {
    const alvoPacienteId = pacienteId || pacienteClinicoAtivo?.pacienteId;
    if (!alvoPacienteId) {
      Toast.show({ type: 'info', text1: 'Nenhum paciente disponível para PDF' });
      return;
    }

    const result = tipo === 'anamnese'
      ? await exportarAnamnesePdf(alvoPacienteId)
      : tipo === 'plano'
        ? await exportarPlanoTratamentoPdf(alvoPacienteId)
        : tipo === 'prescricao'
          ? await exportarPrescricaoPdf(alvoPacienteId)
          : await exportarHistoricoPacientePdf(alvoPacienteId);

    if (!result.success) {
      Toast.show({ type: 'error', text1: 'Erro ao gerar PDF', text2: result.error || 'Tente novamente' });
      return;
    }

    Toast.show({ type: 'success', text1: 'PDF pronto' });
  }, [pacienteClinicoAtivo?.pacienteId]);

  const dadosFiltrados: ListaItem[] = useMemo(() => {
    if (filtroAtivo === 'todos') {
      const filteredAgendamentos = agendamentos.filter(a => {
        const s = (a.status || '').toLowerCase();
        return ['agendado', 'confirmado', 'realizado', 'pendente', 'urgente', 'atribuido_dentista'].includes(s);
      });
      return [...triagens, ...filteredAgendamentos].sort((a, b) => {
        const aStatus = (a.status || '').toLowerCase();
        const bStatus = (b.status || '').toLowerCase();
        const aPrio = (a.prioridade || '').toLowerCase();
        const bPrio = (b.prioridade || '').toLowerCase();

        const aIsUrgente = aStatus === 'urgente' || aPrio === 'urgente' || aPrio === 'alta';
        const bIsUrgente = bStatus === 'urgente' || bPrio === 'urgente' || bPrio === 'alta';

        if (aIsUrgente && !bIsUrgente) return -1;
        if (!aIsUrgente && bIsUrgente) return 1;

        return new Date(b.created_at || (b as any).appointment_date || (b as any).data_agendamento || 0).getTime() -
          new Date(a.created_at || (a as any).appointment_date || (a as any).data_agendamento || 0).getTime();
      });
    }

    if (filtroAtivo === 'respondido') {
      const tResp = triagens.filter(t => {
        const s = (t.status || '').toLowerCase();
        const hasResp =
          (t.respostas && t.respostas.length > 0) ||
          s === 'respondido' ||
          s === 'completo';
        // Respondido deve continuar visível nesta aba, mesmo quando também estiver realizado.
        return hasResp;
      });
      return tResp.sort((a, b) => new Date(b.created_at || (b as any).appointment_date || (b as any).data_agendamento || 0).getTime() - new Date(a.created_at || (a as any).appointment_date || (a as any).data_agendamento || 0).getTime());
    }

    if (filtroAtivo === 'urgente') {
      const tUrg = triagens.filter(t => {
        const s = (t.status || '').toLowerCase();
        const p = (t.prioridade || '').toLowerCase();
        const hasResp = (t.respostas && t.respostas.length > 0) || s === 'respondido' || s === 'completo';
        const isUrg = s === 'urgente' || p === 'urgente' || p === 'alta' || Number((t as any).intensidade_dor || 0) > 6;
        return isUrg && !hasResp && s !== 'realizado';
      });
      const aUrg = agendamentos.filter(a => {
        const s = (a.status || '').toLowerCase();
        const as = ((a as any).agendamento_status || '').toLowerCase();
        const p = (a.prioridade || '').toLowerCase();
        const isUrg = s === 'urgente' || p === 'urgente' || p === 'alta';
        const isReal = s === 'realizado' || as === 'realizado';
        return isUrg && !isReal;
      });
      return [...tUrg, ...aUrg].sort((a, b) => new Date(b.created_at || (b as any).appointment_date || (b as any).data_agendamento || 0).getTime() - new Date(a.created_at || (a as any).appointment_date || (a as any).data_agendamento || 0).getTime());
    }

    if (filtroAtivo === 'pendente') {
      const tPend = triagens.filter(t => {
        const s = (t.status || '').toLowerCase();
        const p = (t.prioridade || '').toLowerCase();
        const hasResp = (t.respostas && t.respostas.length > 0) || s === 'respondido';
        const isUrg = s === 'urgente' || p === 'urgente' || p === 'alta' || Number((t as any).intensidade_dor || 0) > 6;
        // Apenas triagens pendentes atribuídas ao dentista
        return !hasResp && !isUrg && s === 'pendente' && t.dentista_id === profile?.id;
      });
      // Não incluir agendas de consulta no filtro pendente
      return tPend.sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
    }

    // filtroAtivo === 'realizados' — inclui tanto consultas como triagens com status 'realizado'
    const tReal = triagens.filter(t => {
      const s = String(t.status || '').trim().toLowerCase();
      return s === 'realizado';
    });
    const aReal = agendamentos.filter(a => {
      const s = String(a.status || '').trim().toLowerCase();
      const as = String((a as any).agendamento_status || '').trim().toLowerCase();
      return s === 'realizado' || as === 'realizado';
    });
    return [...tReal, ...aReal].sort((a, b) =>
      new Date((b as any).appointment_date || (b as any).data_agendamento || b.updated_at || b.created_at || 0).getTime() -
      new Date((a as any).appointment_date || (a as any).data_agendamento || a.updated_at || a.created_at || 0).getTime()
    );
  }, [triagens, agendamentos, filtroAtivo, profile?.id]);

  const casosPendentes = useMemo(() => {
    return triagens
      .filter(t => {
        const status = (t.status || 'pendente').toLowerCase();
        const prio = (t.prioridade || 'normal').toLowerCase();
        const respondido = (t.respostas && t.respostas.length > 0) || status === 'respondido';
        // Apenas triagens pendentes atribuídas ao dentista (não urgentes)
        const isAtribuida = t.dentista_id === profile?.id;
        return !respondido && isAtribuida && status === 'pendente';
      })
      .sort((a, b) => {
        return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
      })
      .slice(0, 5);
  }, [triagens, profile?.id]);

  const abrirCaso = (triagem: Triagem) => navigation.getParent()?.navigate('CasoDetalhe', { triagemId: triagem.id });
  const abrirPaciente = (agendamento: Agendamento) => {
    if (!agendamento.patient_id) return;
    navigation.getParent()?.navigate('PacienteHistorico', { pacienteId: agendamento.patient_id, pacienteNome: agendamento.paciente?.nome });
  };

  const handleQuickAction = (screen?: string) => {
    if (!screen) return;
    if (screen === 'CadastrarPaciente') {
      navigation.getParent()?.navigate('CadastrarPaciente');
    } else if (['Agenda', 'Mensagens', 'Pacientes'].includes(screen)) {
      navigation.navigate(screen as any);
    }
    // 'Dashboard' actions stay on current screen (filter change)
  };

  const renderListItem = ({ item }: { item: ListaItem }) => {
    // Garantir que não confundimos uma Triagem com um Agendamento
    if (('appointment_date' in item || 'data_agendamento' in item || 'patient_id' in item) && !('sintoma_principal' in item)) {
      const agendamento = item as Agendamento;
      const statusLower = (agendamento.status || 'pendente').toLowerCase();
      const prioLower = ((agendamento as any).prioridade || 'normal').toLowerCase();

      const isUrgente = statusLower === 'urgente' || prioLower === 'urgente' || prioLower === 'alta';
      const statusAg = ((item as any).agendamento_status || '').toLowerCase();
      const isRealizado = statusLower === 'realizado' || statusAg === 'realizado';

      const effectiveStatus = isRealizado
        ? 'realizado'
        : isUrgente
          ? 'urgente'
          : statusLower;

      const statusInfo = (effectiveStatus === 'urgente' ? STATUS_TRIAGEM.urgente : (APPOINTMENT_STATUS[effectiveStatus] || APPOINTMENT_STATUS.pendente || STATUS_AGENDAMENTO[effectiveStatus] || STATUS_AGENDAMENTO.pendente));
      const agDateLabel = formatRelativeTime(item.appointment_date || item.created_at || '');
      return (
        <TouchableOpacity style={styles.card} onPress={() => abrirPaciente(item as Agendamento)}>
          <View style={styles.cardRow}>
            <Text style={styles.cardTitle}>{(item as Agendamento).paciente?.nome || 'Paciente'}</Text>
            <View style={[styles.badgeContainer, { backgroundColor: statusInfo.color }]}>
              <Ionicons name={statusInfo.icon as any} size={12} color={COLORS.textInverse} />
              <Text style={styles.badgeText}>{statusInfo.label}</Text>
            </View>
          </View>
          <Text style={styles.meta}>
            {TIPOS_CONSULTA[item.tipo || 'consulta']?.label || 'Consulta'}
            {agDateLabel ? ` · ${agDateLabel}` : ''}
          </Text>
        </TouchableOpacity>
      );
    }

    const triagem = item as Triagem;
    const temRespostas = triagem.respostas && triagem.respostas.length > 0;
    const ultimaResposta = temRespostas ? triagem.respostas![0] : null;

    const statusLower = (triagem.status || 'pendente').toLowerCase();
    const prioLower = (triagem.prioridade || 'normal').toLowerCase();

    // Se tem respostas OU o status é explicitamente respondido/completo
    const isRespondido = temRespostas || statusLower === 'respondido' || statusLower === 'completo';

    // Urgente tem prioridade máxima
    const isUrgente = statusLower === 'urgente' || prioLower === 'urgente' || prioLower === 'alta' || Number((triagem as any).intensidade_dor || 0) > 6;

    const effectiveStatus = statusLower === 'realizado'
      ? 'realizado'
      : isRespondido
        ? 'respondido'
        : isUrgente
          ? 'urgente'
          : 'pendente';

    const statusInfo = STATUS_TRIAGEM[effectiveStatus] || STATUS_TRIAGEM.pendente;
    const prioridade = PRIORIDADE[prioLower] || PRIORIDADE.normal;

    return (
      <TouchableOpacity style={styles.card} onPress={() => abrirCaso(triagem)}>
        <View style={styles.cardRow}>
          <Text style={styles.cardTitle}>{triagem.paciente?.nome || 'Paciente'}</Text>
          <View style={[styles.badgeContainer, { backgroundColor: statusInfo.color }]}>
            <Ionicons name={statusInfo.icon as any} size={12} color={COLORS.textInverse} />
            <Text style={styles.badgeText}>{statusInfo.label}</Text>
          </View>
        </View>
        <Text style={styles.meta}>{triagem.sintoma_principal || 'Sem sintoma'} · {formatRelativeTime(triagem.created_at || '')}</Text>

        {temRespostas && ultimaResposta && (
          <View style={styles.responseSummary}>
            <View style={styles.responseHeader}>
              <Ionicons name="person-circle-outline" size={16} color={COLORS.success} />
              <Text style={styles.responseTextDentista}>
                Dr(a). {ultimaResposta.dentista?.nome?.split(' ')[0] || 'Dentista'}
              </Text>
            </View>
            <View style={styles.responseMain}>
              <View style={styles.recommendationRow}>
                <Ionicons name="star" size={14} color="#FFD700" />
                <Text style={styles.recommendationText}>{ultimaResposta.recomendacao || 'Análise concluída'}</Text>
              </View>
              <Text style={styles.observationText} numberOfLines={2}>
                {ultimaResposta.orientacao || ultimaResposta.observacoes || 'Sem observações adicionais'}
              </Text>
            </View>
          </View>
        )}

        {!temRespostas && (
          <Text style={[styles.priority, { color: prioridade.color }]}>{prioridade.label}</Text>
        )}
      </TouchableOpacity>
    );
  };

  const header = (
    <View>
      {/* Specialty Header */}
      <View style={[styles.specHeader, { backgroundColor: COLORS.primary }]}>
        <View style={styles.specHeaderContent}>
          <TouchableOpacity
            style={styles.specAvatarContainer}
            onPress={() => navigation.navigate('Perfil')}
            activeOpacity={0.8}
            accessibilityLabel="Ver perfil"
          >
            {profile?.foto_url ? (
              <Image source={{ uri: profile.foto_url }} style={styles.specAvatarImage} />
            ) : (
              <View style={[styles.specIcon, { backgroundColor: 'rgba(255,255,255,0.2)' }]}>
                <Ionicons name={specConfig.icon as any} size={28} color="white" />
              </View>
            )}
          </TouchableOpacity>
          <View style={styles.specInfo}>
            <Text style={styles.specGreeting}>Olá, Dr(a). {profile?.nome?.split(' ')[0] || 'Dentista'}</Text>
            <Text style={styles.specLabel}>{specConfig.label}</Text>
            <Text style={styles.specDesc}>{specConfig.descricao}</Text>
          </View>
        </View>
      </View>

      {/* Quick Actions por Especialidade */}
      <View style={styles.quickActions}>
        {specConfig.acoesRapidas.map((acao, idx) => (
          <TouchableOpacity
            key={idx}
            style={styles.quickActionBtn}
            onPress={() => handleQuickAction(acao.screen)}
          >
            <View style={[styles.quickActionIcon, { backgroundColor: '#E3F2FD' }]}>
              <Ionicons name={acao.icon as any} size={20} color={COLORS.primary} />
            </View>
            <Text style={styles.quickActionLabel} numberOfLines={1}>{acao.label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      {/* Metrics Grid */}
      <View style={styles.grid}>
        <View style={styles.metric}>
          <Text style={[styles.metricValue, { color: COLORS.success }]}>{dashboard.atendidosSemana}</Text>
          <Text style={styles.metricLabel}>Atendidos na semana</Text>
        </View>
        <View style={styles.metric}>
          <Text style={[styles.metricValue, { color: contadores.pendente > 0 ? COLORS.danger : COLORS.primary }]}>
            {contadores.pendente}
          </Text>
          <Text style={styles.metricLabel}>Casos em espera</Text>
        </View>
        <View style={styles.metric}>
          <Text style={[styles.metricValue, { color: tratamentosPendentes > 0 ? '#C2410C' : COLORS.primary }]}>
            {tratamentosPendentes}
          </Text>
          <Text style={styles.metricLabel}>Tratamentos ativos</Text>
        </View>
        <View style={styles.metric}>
          <Text style={[styles.metricValue, { color: '#BE185D' }]}>{prescricoesEmitidas}</Text>
          <Text style={styles.metricLabel}>Prescrições</Text>
        </View>
      </View>

      {/* Triagens Atribuídas */}
      {casosPendentes.length > 0 && (
        <View style={styles.block}>
          <View style={styles.blockHeader}>
            <Ionicons name="notifications-outline" size={18} color={COLORS.danger} />
            <Text style={styles.blockTitle}>Novas triagens atribuídas</Text>
          </View>
          <Text style={styles.blockSubtext}>Você tem {casosPendentes.length} novos casos aguardando sua análise inicial.</Text>
          {casosPendentes.map((item) => (
            <TouchableOpacity key={item.id} style={styles.line} onPress={() => abrirCaso(item)}>
              <View style={{ flex: 1 }}>
                <Text style={styles.lineTitle}>{item.paciente?.nome || 'Paciente'}</Text>
                <Text style={styles.lineMeta}>{item.sintoma_principal || 'Triagem geral'} · {formatRelativeTime(item.created_at || '')}</Text>
              </View>
              <Ionicons name="chevron-forward" size={20} color={COLORS.textSecondary} />
            </TouchableOpacity>
          ))}
        </View>
      )}

      <View style={styles.block}>
        <View style={styles.blockHeader}>
          <Ionicons name="document-text-outline" size={18} color={COLORS.primary} />
          <Text style={styles.blockTitle}>Documentação clínica</Text>
        </View>
        <Text style={styles.blockSubtext}>
          {pacienteFoco.pacienteId
            ? `Paciente em foco: ${pacienteFoco.pacienteNome}`
            : 'Sem paciente em foco. Selecione um caso para abrir os módulos clínicos.'}
        </Text>

        {pacientesClinicos.length > 0 && (
          <View style={styles.patientSelector}>
            {pacientesClinicos.map((item) => {
              const ativo = item.pacienteId === pacienteClinicoAtivo?.pacienteId;
              return (
                <TouchableOpacity
                  key={item.pacienteId}
                  style={[styles.patientChip, ativo && styles.patientChipActive]}
                  onPress={() => setPacienteSelecionadoId(item.pacienteId)}
                >
                  <Text style={[styles.patientChipText, ativo && styles.patientChipTextActive]}>
                    {item.pacienteNome}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        )}

        {!!pacienteClinicoAtivo?.pacienteId && (
          <Text style={styles.patientSelectionHint}>Paciente escolhido para abrir e guardar documentos: {pacienteClinicoAtivo.pacienteNome}</Text>
        )}

        <View style={styles.modulesGrid}>
          <View style={[styles.moduleCard, styles.moduleCardAnamnese]}>
            <View style={[styles.moduleIconWrap, styles.moduleIconWrapAnamnese]}>
              <Ionicons name="clipboard-outline" size={20} color="#7C3AED" />
            </View>
            <Text style={styles.moduleEyebrow}>Anamnese</Text>
            <Text style={styles.moduleTitle}>Histórico clínico</Text>
            <Text style={styles.moduleText}>Queixa principal, alergias, medicamentos e observações.</Text>
            <View style={styles.moduleActions}>
              <TouchableOpacity style={styles.moduleGhostBtn} onPress={() => abrirModuloClinico('Anamnese')}>
                <Text style={styles.moduleGhostText}>Abrir</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.modulePrimaryBtn} onPress={() => void gerarPdfDocumento('anamnese')}>
                <Text style={styles.modulePrimaryText}>PDF</Text>
              </TouchableOpacity>
            </View>
          </View>

          <View style={[styles.moduleCard, styles.moduleCardPlano]}>
            <View style={[styles.moduleIconWrap, styles.moduleIconWrapPlano]}>
              <Ionicons name="medkit-outline" size={20} color="#0F766E" />
            </View>
            <Text style={styles.moduleEyebrow}>Plano</Text>
            <Text style={styles.moduleTitle}>Plano de tratamento</Text>
            <Text style={styles.moduleText}>Procedimentos, sessões, estado e soma total por paciente.</Text>
            <View style={styles.moduleActions}>
              <TouchableOpacity style={styles.moduleGhostBtn} onPress={() => abrirModuloClinico('PlanoTratamento')}>
                <Text style={styles.moduleGhostText}>Abrir</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.modulePrimaryBtn} onPress={() => void gerarPdfDocumento('plano')}>
                <Text style={styles.modulePrimaryText}>PDF</Text>
              </TouchableOpacity>
            </View>
          </View>

          <View style={[styles.moduleCard, styles.moduleCardPrescricao]}>
            <View style={[styles.moduleIconWrap, styles.moduleIconWrapPrescricao]}>
              <Ionicons name="medical-outline" size={20} color="#BE185D" />
            </View>
            <Text style={styles.moduleEyebrow}>Prescrição</Text>
            <Text style={styles.moduleTitle}>Receituário</Text>
            <Text style={styles.moduleText}>Medicamentos, dose, frequência, duração e assinatura clínica.</Text>
            <View style={styles.moduleActions}>
              <TouchableOpacity style={styles.moduleGhostBtn} onPress={() => abrirModuloClinico('Prescricao')}>
                <Text style={styles.moduleGhostText}>Abrir</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.modulePrimaryBtn} onPress={() => void gerarPdfDocumento('prescricao')}>
                <Text style={styles.modulePrimaryText}>PDF</Text>
              </TouchableOpacity>
            </View>
          </View>

          <View style={[styles.moduleCard, styles.moduleCardEvolucao]}>
            <View style={[styles.moduleIconWrap, styles.moduleIconWrapEvolucao]}>
              <Ionicons name="fitness-outline" size={20} color="#7C3AED" />
            </View>
            <Text style={styles.moduleEyebrow}>Evolução</Text>
            <Text style={styles.moduleTitle}>Evolução Clínica</Text>
            <Text style={styles.moduleText}>Histórico de procedimentos realizados, notas e conduta clínica.</Text>
            <View style={styles.moduleActions}>
              <TouchableOpacity style={styles.moduleGhostBtn} onPress={() => abrirModuloClinico('EvolucaoClinica')}>
                <Text style={styles.moduleGhostText}>Abrir</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </View>

      <View style={styles.block}>
        <View style={styles.blockHeader}>
          <Ionicons name="albums-outline" size={18} color={COLORS.primary} />
          <Text style={styles.blockTitle}>Documentos recentes</Text>
        </View>
        {documentosRecentes.length === 0 ? (
          <Text style={styles.empty}>Nenhum documento recente.</Text>
        ) : (
          documentosRecentes.map((item) => (
            <TouchableOpacity key={item.id} style={styles.docLine} onPress={() => void gerarPdfDocumento(item.tipo, item.pacienteId)}>
              <View style={styles.docIcon}>
                <Ionicons
                  name={item.tipo === 'anamnese' ? 'clipboard-outline' : item.tipo === 'plano' ? 'medkit-outline' : 'medical-outline'}
                  size={16}
                  color={COLORS.primary}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.lineTitle}>
                  {item.tipo === 'anamnese'
                    ? 'Anamnese'
                    : item.tipo === 'plano'
                      ? 'Plano'
                      : item.quantidade && item.quantidade > 1
                        ? `Prescrições (${item.quantidade})`
                        : 'Prescrição'} - {item.pacienteNome}
                </Text>
                <Text style={styles.lineMeta}>{formatRelativeTime(item.data)}</Text>
              </View>
              <Ionicons name="document-attach-outline" size={18} color={COLORS.textSecondary} />
            </TouchableOpacity>
          ))
        )}
      </View>



      {/* Próximos atendimentos */}
      <View style={styles.block}>
        <View style={styles.blockHeader}>
          <Ionicons name="time" size={18} color={COLORS.primary} />
          <Text style={styles.blockTitle}>Próximos atendimentos</Text>
        </View>
        {dashboard.proximos.length === 0 ? (
          <Text style={styles.empty}>Nenhum agendado para hoje.</Text>
        ) : (
          dashboard.proximos.map((item) => (
            <TouchableOpacity key={item.id} style={styles.line} onPress={() => abrirPaciente(item)}>
              <View style={{ flex: 1 }}>
                <Text style={styles.lineTitle}>{item.paciente?.nome || 'Paciente'}</Text>
                <Text style={styles.lineMeta}>
                  {new Date(item.appointment_date || '').toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })} · {TIPOS_CONSULTA[item.tipo || 'consulta']?.label || 'Consulta'}
                </Text>
              </View>
              <View style={styles.timeChip}>
                <Text style={styles.timeChipText}>
                  {Math.max(0, Math.round((new Date(item.appointment_date || '').getTime() - Date.now()) / 60000))} min
                </Text>
              </View>
            </TouchableOpacity>
          ))
        )}
      </View>

      {/* Pacientes Atendidos */}
      <View style={styles.block}>
        <View style={styles.blockHeader}>
          <Ionicons name="people-outline" size={20} color={COLORS.primary} />
          <Text style={styles.blockTitle}>Resumo de Atendimentos</Text>
        </View>
        <View style={styles.finRow}>
          {dashboard.atendidosHoje > 0 && (
            <View style={styles.finItem}>
              <Text style={styles.finLabelUpper}>ATENDIDOS HOJE</Text>
              <Text style={[styles.finValue, { color: COLORS.success }]}>{dashboard.atendidosHoje}</Text>
            </View>
          )}
          <View style={styles.finItem}>
            <Text style={styles.finLabelUpper}>ATENDIDOS NA SEMANA</Text>
            <Text style={[styles.finValue, { color: COLORS.primary }]}>{dashboard.atendidosSemana}</Text>
          </View>
        </View>
      </View>

      {/* Filtros */}
      <View style={[styles.filters, Platform.OS === 'web' && styles.filtersWeb]}>
        {([
          ['todos', 'Todos'],
          ['pendente', Platform.OS === 'web' ? 'Pendente' : 'Pend.', contadores.pendente],
          ['urgente', Platform.OS === 'web' ? 'Urgente' : 'Urg.', contadores.urgente],
          ['respondido', Platform.OS === 'web' ? 'Respondido' : 'Resp.', contadores.respondido],
          ['realizados', Platform.OS === 'web' ? 'Realizados' : 'Realiz.', contadores.realizados],
        ] as const).map(([id, label, count]) => (
          <TouchableOpacity
            key={id}
            style={[
              styles.filter,
              filtroAtivo === id && { backgroundColor: specConfig.color, borderColor: specConfig.color },
              Platform.OS === 'web' && styles.filterWeb
            ]}
            onPress={() => setFiltroAtivo(id)}
          >
            <Text style={[styles.filterText, filtroAtivo === id && styles.filterTextActive]}>
              {label} {count !== undefined ? `(${count})` : ''}
            </Text>
          </TouchableOpacity>
        ))}
      </View>
    </View>
  );

  return (
    <View style={styles.container}>
      {loading ? (
        <View style={styles.center}>
          <Ionicons name={specConfig.icon as any} size={48} color={specConfig.color} />
          <Text style={[styles.empty, { marginTop: 12 }]}>Carregando painel...</Text>
        </View>
      ) : (
        <FlatList
          data={dadosFiltrados}
          extraData={{ filtroAtivo, count: dadosFiltrados.length }}
          keyExtractor={(item, index) => `${'sintoma_principal' in item ? 'tri' : 'ag'}-${item.id || index}`}
          renderItem={renderListItem}
          ListHeaderComponent={header}
          ListEmptyComponent={<View style={styles.center}><Text style={styles.empty}>Nenhum item para este filtro.</Text></View>}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[COLORS.primary]} />}
          contentContainerStyle={[
            styles.content,
            Platform.OS === 'web' && styles.webContent
          ]}
        />
      )}

    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.background },
  content: { paddingBottom: 110 },
  webContent: {
    maxWidth: 1100,
    width: '100%',
    alignSelf: 'center',
    paddingBottom: 160, // Increased for web to clear the absolute tab bar
  },

  // Specialty Header
  specHeader: {
    paddingTop: 8,
    paddingBottom: 20,
    paddingHorizontal: SIZES.md,
    borderBottomLeftRadius: 24,
    borderBottomRightRadius: 24,
    marginBottom: SIZES.md,
  },
  specHeaderContent: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  specAvatarContainer: {
    width: 56,
    height: 56,
    borderRadius: 28,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.4)',
    backgroundColor: 'rgba(255,255,255,0.2)',
  },
  specAvatarImage: {
    width: '100%',
    height: '100%',
    borderRadius: 28,
    resizeMode: 'cover',
  },
  specIcon: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  specInfo: { flex: 1 },
  specGreeting: { color: 'rgba(255,255,255,0.85)', fontSize: SIZES.fontMd },
  specLabel: { color: 'white', fontSize: SIZES.fontXl, fontWeight: '700', marginTop: 2 },
  specDesc: { color: 'rgba(255,255,255,0.7)', fontSize: SIZES.fontSm, marginTop: 2 },

  // Quick Actions
  quickActions: {
    flexDirection: 'row',
    paddingHorizontal: SIZES.md,
    gap: SIZES.sm,
    marginBottom: SIZES.md,
  },
  quickActionBtn: { flex: 1, alignItems: 'center', gap: 6 },
  quickActionIcon: {
    width: 48,
    height: 48,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickActionLabel: { fontSize: SIZES.fontXs + 1, fontWeight: '600', color: COLORS.text, textAlign: 'center' },

  // Grid
  grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', marginBottom: SIZES.md, paddingHorizontal: SIZES.md },
  metric: {
    width: Platform.OS === 'web' ? '23.5%' : '48%',
    backgroundColor: COLORS.surface,
    borderRadius: SIZES.radiusMd,
    padding: SIZES.md,
    marginBottom: SIZES.sm,
    ...SHADOWS.sm,
  },
  metricValue: { fontSize: SIZES.fontXxl, fontWeight: '700' },
  metricLabel: { marginTop: 4, fontSize: SIZES.fontSm, color: COLORS.textSecondary },

  // Blocks
  block: {
    backgroundColor: COLORS.surface,
    borderRadius: SIZES.radiusMd,
    padding: SIZES.md,
    marginBottom: SIZES.md,
    marginHorizontal: SIZES.md,
    ...SHADOWS.sm,
  },
  blockHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: SIZES.sm },
  blockTitle: { fontSize: SIZES.fontLg, fontWeight: '700', color: COLORS.text },
  blockSubtext: { fontSize: SIZES.fontSm, color: COLORS.textSecondary, marginBottom: SIZES.md },
  patientSelector: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SIZES.sm,
    marginBottom: SIZES.md,
  },
  patientChip: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: SIZES.radiusFull,
    borderWidth: 1,
    borderColor: '#D7E0EA',
    backgroundColor: '#FFFFFF',
  },
  patientChipActive: {
    backgroundColor: COLORS.primary,
    borderColor: COLORS.primary,
  },
  patientChipText: {
    color: COLORS.text,
    fontSize: SIZES.fontSm,
    fontWeight: '700',
  },
  patientChipTextActive: {
    color: COLORS.textInverse,
  },
  patientSelectionHint: {
    fontSize: SIZES.fontSm,
    color: COLORS.primary,
    fontWeight: '700',
    marginBottom: SIZES.md,
  },
  modulesGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SIZES.sm,
    justifyContent: 'space-between',
  },
  moduleCard: {
    width: Platform.OS === 'web' ? '32%' : '100%',
    minHeight: Platform.OS === 'web' ? 230 : 210,
    backgroundColor: '#FCFCFD',
    borderRadius: 24,
    padding: SIZES.md + 2,
    borderWidth: 1,
    borderColor: '#E7EDF5',
    ...SHADOWS.sm,
  },
  moduleCardAnamnese: {
    backgroundColor: '#FCFAFF',
  },
  moduleCardPlano: {
    backgroundColor: '#F8FFFE',
  },
  moduleCardPrescricao: {
    backgroundColor: '#FFF9FC',
  },
  moduleCardEvolucao: {
    backgroundColor: '#FBF8FF',
  },
  moduleIconWrap: {
    width: 50,
    height: 50,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#FFFFFF',
    marginBottom: 14,
    borderWidth: 1,
    borderColor: '#EEF2F7',
  },
  moduleIconWrapAnamnese: {
    backgroundColor: '#F5F1FF',
    borderColor: '#E9DDFF',
  },
  moduleIconWrapPlano: {
    backgroundColor: '#ECFDF5',
    borderColor: '#CFF6E2',
  },
  moduleIconWrapPrescricao: {
    backgroundColor: '#FDF2F8',
    borderColor: '#F8D7E7',
  },
  moduleIconWrapEvolucao: {
    backgroundColor: '#F3E8FF',
    borderColor: '#E9D5FF',
  },
  moduleEyebrow: {
    fontSize: SIZES.fontXs,
    fontWeight: '700',
    color: COLORS.primary,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  moduleTitle: {
    fontSize: SIZES.fontLg,
    fontWeight: '700',
    color: COLORS.text,
    marginTop: 2,
  },
  moduleText: {
    fontSize: SIZES.fontSm,
    color: COLORS.textSecondary,
    lineHeight: 21,
    marginTop: 8,
    minHeight: 64,
  },
  moduleActions: {
    flexDirection: 'row',
    gap: SIZES.sm,
    marginTop: 'auto',
    paddingTop: SIZES.md,
  },
  moduleGhostBtn: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: SIZES.radiusFull,
    paddingVertical: 12,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#D7E0EA',
  },
  moduleGhostText: {
    color: COLORS.text,
    fontSize: SIZES.fontSm,
    fontWeight: '700',
  },
  modulePrimaryBtn: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: SIZES.radiusFull,
    paddingVertical: 12,
    backgroundColor: COLORS.primary,
  },
  modulePrimaryText: {
    color: COLORS.textInverse,
    fontSize: SIZES.fontSm,
    fontWeight: '700',
  },
  line: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: SIZES.sm,
    borderTopWidth: 1,
    borderTopColor: COLORS.divider,
  },
  lineTitle: { fontSize: SIZES.fontMd, fontWeight: '600', color: COLORS.text },
  lineMeta: { marginTop: 2, fontSize: SIZES.fontSm, color: COLORS.textSecondary },
  timeChip: {
    backgroundColor: '#FFF3E0',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: SIZES.radiusFull,
  },
  timeChipText: { fontSize: SIZES.fontSm, fontWeight: '700', color: '#E65100' },
  docLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SIZES.sm,
    paddingVertical: SIZES.sm,
    borderTopWidth: 1,
    borderTopColor: COLORS.divider,
  },
  docIcon: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#EEF2FF',
  },

  // Financeiro
  finRow: { flexDirection: 'row', gap: SIZES.sm, marginBottom: SIZES.sm },
  finItem: { flex: 1, paddingVertical: 4 },
  printContainer: { 
    alignItems: 'flex-end', 
    width: '100%', 
    marginBottom: SIZES.lg, 
    marginTop: SIZES.sm,
    zIndex: 10 
  },
  finLabel: { fontSize: SIZES.fontXs + 1, color: COLORS.textSecondary, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.5 },
  finLabelUpper: { 
    fontSize: 10, 
    fontWeight: '600', 
    color: '#64748B', 
    textTransform: 'uppercase', 
    letterSpacing: 0.5,
    marginBottom: 4
  },
  finValue: { fontSize: SIZES.fontLg, fontWeight: '700', marginTop: 0 },
  finDetail: { fontSize: SIZES.fontSm, color: COLORS.text, marginTop: 0, fontWeight: '500' },
  procSection: { marginTop: SIZES.sm, paddingTop: SIZES.sm, borderTopWidth: 1, borderTopColor: COLORS.divider },
  procTitle: { fontSize: SIZES.fontSm, fontWeight: '700', color: COLORS.text, marginBottom: 6 },
  procRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4 },
  procDot: { width: 8, height: 8, borderRadius: 4 },
  procText: { flex: 1, fontSize: SIZES.fontSm, color: COLORS.textSecondary },
  procCount: { fontSize: SIZES.fontSm, fontWeight: '700', color: COLORS.text },

  printBillingBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#7C3AED',
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: 12,
    gap: 8,
    ...SHADOWS.md,
  },
  printBillingBtnText: {
    color: 'white',
    fontSize: SIZES.fontSm,
    fontWeight: '600',
  },

  // Filters
  filters: { flexDirection: 'row', flexWrap: 'wrap', gap: SIZES.sm, marginBottom: SIZES.sm, paddingHorizontal: SIZES.md },
  filter: {
    backgroundColor: COLORS.surface,
    borderRadius: SIZES.radiusFull,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  filterText: { fontSize: SIZES.fontSm, fontWeight: '600', color: COLORS.textSecondary },
  filterTextActive: { color: COLORS.textInverse },
  filtersWeb: {
    paddingVertical: SIZES.sm,
    flexWrap: 'nowrap',
    overflow: 'scroll',
  },
  filterWeb: {
    paddingHorizontal: 20,
    minWidth: 100,
    alignItems: 'center',
  },

  // Cards
  card: {
    backgroundColor: COLORS.surface,
    borderRadius: SIZES.radiusMd,
    padding: SIZES.md,
    marginBottom: SIZES.sm,
    marginHorizontal: SIZES.md,
    ...SHADOWS.sm,
  },
  cardRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: SIZES.sm },
  cardTitle: { flex: 1, fontSize: SIZES.fontMd, fontWeight: '700', color: COLORS.text },
  meta: { marginTop: 6, fontSize: SIZES.fontSm, color: COLORS.textSecondary },
  badgeContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: SIZES.radiusFull,
    overflow: 'hidden',
  },
  badgeText: {
    color: COLORS.textInverse,
    fontSize: Platform.OS === 'web' ? SIZES.fontSm : SIZES.fontXs,
    fontWeight: '700',
  },
  priority: { marginTop: 6, fontSize: SIZES.fontSm, fontWeight: '700' },

  responseSummary: {
    marginTop: SIZES.md,
    backgroundColor: '#F1F8E9',
    borderRadius: SIZES.radiusMd,
    padding: SIZES.md,
    borderLeftWidth: 4,
    borderLeftColor: COLORS.success,
  },
  responseHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 6,
  },
  responseTextDentista: {
    fontSize: SIZES.fontSm,
    fontWeight: '700',
    color: COLORS.success,
  },
  responseMain: {
    gap: 4,
  },
  recommendationRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  recommendationText: {
    fontSize: SIZES.fontSm,
    fontWeight: '700',
    color: '#388E3C',
  },
  observationText: {
    fontSize: SIZES.fontSm,
    color: COLORS.textSecondary,
    fontStyle: 'italic',
  },

  // Misc
  center: { alignItems: 'center', justifyContent: 'center', paddingVertical: SIZES.xl },
  empty: { fontSize: SIZES.fontSm, color: COLORS.textSecondary },

  // FAB
  fab: {
    position: 'absolute',
    right: SIZES.lg,
    bottom: Platform.OS === 'web' ? 80 : SIZES.lg,
    flexDirection: 'row',
    alignItems: 'center',
    gap: SIZES.sm,
    borderRadius: SIZES.radiusFull,
    paddingHorizontal: SIZES.md,
    paddingVertical: 14,
    ...SHADOWS.lg,
  },
  fabText: { color: COLORS.textInverse, fontSize: SIZES.fontMd, fontWeight: '700' },
});

export default DashboardScreen;
